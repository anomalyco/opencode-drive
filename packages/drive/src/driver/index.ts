import { rm } from "node:fs/promises"
import { basename, resolve } from "node:path"
import * as Effect from "effect/Effect"
import * as Cause from "effect/Cause"
import * as Deferred from "effect/Deferred"
import * as Exit from "effect/Exit"
import * as Layer from "effect/Layer"
import * as Scope from "effect/Scope"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { isValidName } from "../instance/names.js"
import * as OpenCodeInstance from "../instance/runtime.js"
import * as SimulationConnector from "../simulation/connector.js"
import { createScriptFileSystem } from "../instance/filesystem.js"
import { hasGitMetadata } from "../instance/project.js"
import type {
  OpenCodeConfig,
  OpenCodeTuiConfig,
  Project,
  Setup,
} from "../project.js"
import packageJson from "../../package.json" with { type: "json" }
import * as ReplayRecorder from "../replay/recorder.js"
import * as ReplayStore from "../replay/store.js"
import { keypressesPath } from "../recording/keypresses.js"
import { marksPath } from "../recording/marks.js"
import { pointersPath } from "../recording/pointer.js"
import { error, type OpenCodeDriverError } from "./error.js"
import type * as LlmController from "./llm-controller.js"
import * as OpenCodeProject from "./project.js"
import * as PreparedDriver from "./prepared.js"
import * as SharedEffect from "./shared.js"
import * as OpenCodeServer from "./server.js"
import * as OpenCodeUi from "./ui.js"
import { reportExport } from "../log.js"
import { decodeRunReport, type RunReport } from "./report.js"
import {
  getRunnerOptions,
  normalizeExports,
  type RunnerOptions,
} from "./runner-options.js"
import * as ToolController from "../tool/controller.js"
import { guardTimeout, makeAct } from "../host/act.js"
import { makeEnvironment } from "../host/env.js"
import { isLlmHost, llmOptionsOf } from "../host/llm.js"
import { bindToolHosts } from "../host/tool.js"
import {
  noopRecorder,
  type Hosts,
  type HostsContext,
  type HostsDriver,
  type HostsError,
  type HostsSettleError,
  type NoReservedHostKeys,
  type QueryContext,
  type StepRecorder,
} from "../host/types.js"

export interface Options<HS extends Hosts, Net extends boolean = false> {
  readonly hosts: HS & NoReservedHostKeys<HS>
  readonly project?: Project
  readonly config?: OpenCodeConfig
  readonly tuiConfig?: OpenCodeTuiConfig
  readonly setup?: Setup
  readonly opencode?: OpenCodeServer.Target
  /** Simulated LLM timeouts, e.g. a longer settlementTimeout for hang scenarios. */
  readonly llm?: LlmController.Options
  /** Enables the chaos network controls and exposes `ctx.network`. */
  readonly network?: Net
  readonly keepArtifacts?: boolean
  /** Step recorder for host actions and observations. Overrides the replay recorder. */
  readonly recorder?: StepRecorder
}

/** Options for the programmatic make() entry; scripts never pass export options. */
export type MakeOptions<HS extends Hosts, Net extends boolean = false> =
  Options<HS, Net> & RunnerOptions

export type HostsOptions<HS extends Hosts, Net extends boolean = false> = Options<HS, Net>

const makeWithServices = <const HS extends Hosts, Net extends boolean = false>(
  options: Options<HS, Net>,
  runnerOptions: RunnerOptions = {},
) =>
  Effect.gen(function* () {
    const exports = normalizeExports(
      runnerOptions.export ?? getRunnerOptions().export,
    )
    const replay = exports.includes("replay")
    const keepVideo = exports.includes("video")
    const script = runnerOptions.script ?? getRunnerOptions().script
    if (
      options === undefined ||
      typeof (options as { readonly hosts?: unknown }).hosts !== "object" ||
      (options as { readonly hosts?: unknown }).hosts === null
    )
      return yield* Effect.fail(error("hosts", "hosts option is required"))
    for (const key of Object.keys(options.hosts)) {
      if (key === "env" || key === "server")
        return yield* Effect.fail(
          error("hosts", `host id "${key}" is reserved`),
        )
      if (!isValidName(key))
        return yield* Effect.fail(
          error(
            "hosts",
            `invalid host id "${key}": use 1-64 letters, numbers, dots, underscores, or dashes starting with a letter or number`,
          ),
        )
    }
    const declaredEntries = Object.entries(options.hosts)
    const llmHosts = declaredEntries.filter(([, host]) => isLlmHost(host))
    if (llmHosts.length > 1)
      return yield* Effect.fail(
        error("hosts", "only one llm() host may be declared per run"),
      )
    const llmHost = llmHosts[0]
    const llmOptions =
      options.llm === undefined && llmHost === undefined
        ? undefined
        : {
            ...options.llm,
            ...(llmHost === undefined ? {} : llmOptionsOf(llmHost[1])),
          }
    const bound = yield* bindToolHosts(declaredEntries)
    const entries = bound.entries
    const toolHosts = bound.coordinator
    const tuiConfig =
      replay && options.tuiConfig?.animations === undefined
        ? { ...options.tuiConfig, animations: false }
        : options.tuiConfig
    const project = yield* OpenCodeProject.make({
      project: options.project,
      config: options.config,
      tui: tuiConfig,
      setup: ToolController.composeSetup(toolHosts.controller, options.setup),
      keepArtifacts: options.keepArtifacts,
      prepare: entries.flatMap(([hostId, host]) =>
        host.prepare === undefined
          ? []
          : [{ hostId, prepare: (ctx) => host.prepare!(ctx) }],
      ),
    })
    const target = OpenCodeServer.resolveTarget(options.opencode)
    const instance = yield* OpenCodeInstance.make({
      artifacts: project.artifacts,
      directory: project.directory,
      name: `library-${crypto.randomUUID().slice(0, 12)}`,
      command: target.command,
      dev: target.dev,
      env: target.env,
      network: options.network,
    }, toolHosts.controller).pipe(
      Effect.mapError((cause) => error("server.prepare", cause)),
    )
    const prepared = yield* PreparedDriver.makeWithServices(instance, {
      artifactsRetained: options.keepArtifacts ?? false,
      compatibility: target.compatibility,
      ...(llmOptions === undefined ? {} : { llm: llmOptions }),
    })
    let recorder: StepRecorder = options.recorder ?? noopRecorder
    let replayRecorder: ReplayRecorder.ReplayRecorder | undefined
    if (options.recorder === undefined && replay) {
      const media = yield* instance.media
      const store = yield* ReplayStore.make(media, {
        id: basename(instance.artifacts),
        source: {
          tool: "drive",
          version: packageJson.version,
          ...(script === undefined ? {} : { script }),
        },
        hosts: [],
      }).pipe(Effect.mapError((cause) => error("replay.init", cause)))
      const created = yield* ReplayRecorder.make(store, { deferBoot: true })
      replayRecorder = created
      recorder = created as unknown as StepRecorder
    }
    const activeReplayRecorder = replayRecorder
    let replayReported = false
    let settledVideos: ReadonlyArray<{
      readonly host: string
      readonly path: string
      readonly timeline?: string
      readonly mime?: string
      readonly tStartNs?: string
      readonly durationMs?: number
      readonly trimmedStartMs?: number
    }> = []
    let cleanedVideos = false
    const cleanupTemporaryRecordings = (): Effect.Effect<void> => {
      if (!replay || keepVideo || cleanedVideos) return Effect.void
      cleanedVideos = true
      const paths = new Set<string>()
      const addTimelineSidecars = (timeline: string) => {
        const canonical = resolve(timeline)
        paths.add(canonical)
        paths.add(marksPath(canonical))
        paths.add(keypressesPath(canonical))
        paths.add(pointersPath(canonical))
      }
      for (const allocated of instance.allocatedRecordings()) {
        paths.add(resolve(allocated.video))
        addTimelineSidecars(allocated.timeline)
      }
      for (const recording of settledVideos) {
        paths.add(resolve(recording.path))
        if (recording.timeline !== undefined)
          addTimelineSidecars(recording.timeline)
      }
      return Effect.promise(() =>
        Promise.all(
          [...paths].map((path) =>
            rm(path, { force: true }).catch(() => undefined),
          ),
        ).then(() => undefined),
      )
    }
    const finalizeReplay = (
      input?: ReplayRecorder.FinalizeInput,
    ): Effect.Effect<string | undefined, OpenCodeDriverError> => {
      if (activeReplayRecorder === undefined) {
        return cleanupTemporaryRecordings().pipe(
          Effect.map(() => undefined),
        )
      }
      const videos = settledVideos.map((recording) => ({
        file: recording.path,
        host: recording.host,
        mime: recording.mime ?? "video/mp4",
        ...(recording.tStartNs === undefined
          ? {}
          : { tStartNs: recording.tStartNs }),
        ...(recording.durationMs === undefined
          ? {}
          : { durationMs: recording.durationMs }),
      }))
      return activeReplayRecorder
        .finalize({
          ...input,
          ...(videos.length === 0 ? {} : { videos }),
        })
        .pipe(
          Effect.mapError((cause) => error("replay.finalize", cause)),
          Effect.map((path) => path),
          Effect.tap((path) =>
            Effect.sync(() => {
              if (replayReported) return
              replayReported = true
              reportExport("replay", path)
            }),
          ),
          Effect.ensuring(Effect.suspend(cleanupTemporaryRecordings)),
        )
    }
    const withReplay = (
      report: RunReport,
      replay: string | undefined,
    ): Effect.Effect<RunReport, OpenCodeDriverError> =>
      replay === undefined
        ? Effect.succeed(report)
        : decodeRunReport({
            artifacts: report.artifacts,
            retained: report.retained,
            recordings: report.recordings,
            compatibility: report.compatibility,
            replay,
          }).pipe(
            Effect.mapError((cause) => error("report.make", cause)),
          )
    const operationFailure = yield* Deferred.make<
      never,
      OpenCodeUi.UiTimeoutError
    >()
    const hostExitFailure = yield* Deferred.make<never, OpenCodeDriverError>()
    const onTimeout = (timeout: OpenCodeUi.UiTimeoutError) =>
      Deferred.fail(operationFailure, timeout).pipe(Effect.asVoid)
    const guard = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      guardTimeout(effect, onTimeout)
    const parentScope = yield* Scope.Scope
    const controller = yield* makeEnvironment({
      hosts: entries.map(([id, host]) => ({ id, host })),
      instance,
      parentScope,
      artifacts: instance.artifacts,
      compatibility: target.compatibility ?? "preferred",
      llm: prepared.llmController,
      recorder,
      server: {
        launch: () => prepared.server.launch(),
        kill: () => prepared.server.kill(),
      },
      ...(activeReplayRecorder === undefined
        ? {}
        : {
            markVideoStart: (hostId: string) =>
              activeReplayRecorder.markVideoStart(hostId),
          }),
      network: prepared.network,
      exports,
      guard,
      reportUnexpectedExit: ({ hostId, kindLabel, status, detail }) =>
        Deferred.fail(
          hostExitFailure,
          error(
            kindLabel === "Rune desktop" ? "gui.exit" : "tui.exit",
            `${kindLabel} "${hostId}" exited with status ${status}${
              detail === undefined || detail === "" ? "" : `\n\n${detail}`
            }`,
          ),
        ).pipe(Effect.asVoid),
    })
    let settledBaseCompleted = false
    yield* Effect.addFinalizer((exit) =>
      Effect.gen(function* () {
        if (!settledBaseCompleted) {
          yield* controller.stopAll().pipe(Effect.ignore)
          const fallback = yield* controller
            .settleRecordings()
            .pipe(Effect.catchCause(() => Effect.succeed(undefined)))
          if (fallback !== undefined && fallback.videos.length > 0)
            settledVideos = fallback.videos
        }
        if (activeReplayRecorder !== undefined)
          yield* finalizeReplay(
            Exit.isFailure(exit)
              ? {
                  status: "fail",
                  failure: ReplayRecorder.exitFailure(exit.cause),
                  cause: exit.cause,
                }
              : {
                  status: "fail",
                  failure: { message: "run ended before settlement" },
                },
          ).pipe(Effect.ignore)
        yield* cleanupTemporaryRecordings().pipe(Effect.ignore)
      }),
    )
    yield* toolHosts.bindControls(prepared.tools)
    const opencode = yield* controller.startServer()
    yield* toolHosts.attachDynamic()
    yield* controller.startAuto()
    if (activeReplayRecorder !== undefined)
      yield* activeReplayRecorder
        .captureBoot()
        .pipe(Effect.mapError((cause) => error("replay.boot", cause)))
    const actRuntime = yield* makeAct({
      slots: controller.slots,
      environment: { act: (op, args) => controller.act(op, args) },
      recorder,
      onTimeout,
    })
    const queryContext: QueryContext = {
      settled: (description) => recorder.settled(description),
    }
    const hosts: Record<string, unknown> = {}
    for (const [id] of entries) {
      const boundAct = (op: string, ...args: unknown[]) =>
        actRuntime({
          host: id,
          op,
          ...(args.length > 0 && args[0] !== undefined
            ? { args: args[0] }
            : {}),
        })
      hosts[id] = controller.hostApi(id, boundAct, queryContext)
    }
    const protectGit = yield* Effect.promise(() =>
      hasGitMetadata(instance.directory),
    )
    const fs = createScriptFileSystem(instance.directory, { git: protectGit })
    const network = options.network
      ? { connections: () => prepared.network.connections() }
      : undefined
    const context = {
      act: actRuntime,
      hosts,
      ...(network === undefined ? {} : { network }),
      opencode,
      environment: instance.environment,
      directory: instance.directory,
      artifacts: instance.artifacts,
      fs,
    } as HostsContext<HS, Net>
    const settleBase = yield* SharedEffect.make(
      Effect.gen(function* () {
        const baseExit = yield* Effect.exit(prepared.settle())
        const stopExit = yield* Effect.exit(controller.stopAll())
        const recordings = yield* controller.settleRecordings()
        const toolsExit = yield* Effect.exit(toolHosts.settle())
        const settled = Exit.asVoidAll([
          baseExit,
          stopExit,
          recordings.exit,
          toolsExit,
        ])
        settledVideos = recordings.videos
        const replayOnly = replay && !keepVideo
        const recordingPaths = replayOnly
          ? []
          : [
              ...new Set([
                ...(Exit.isSuccess(baseExit) ? baseExit.value.recordings : []),
                ...recordings.paths,
              ]),
            ]
        yield* Effect.sync(() => {
          for (const recording of recordingPaths)
            reportExport("recording", recording)
        })
        if (Exit.isFailure(settled)) return yield* Effect.failCause(settled.cause)
        if (Exit.isFailure(baseExit))
          return yield* Effect.die(new Error("unreachable settlement result"))
        const base = baseExit.value
        const compatibility = [
          ...base.compatibility,
          ...controller.compatibility(),
        ]
        const report = yield* decodeRunReport({
          artifacts: base.artifacts,
          retained: base.retained,
          recordings: recordingPaths,
          compatibility,
        }).pipe(Effect.mapError((cause) => error("report.make", cause)))
        return report
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            settledBaseCompleted = true
          }),
        ),
      ),
    )
    const settleWithFailure = () =>
      Effect.gen(function* () {
        const settlement = yield* Effect.exit(settleBase)
        if (yield* Deferred.isDone(operationFailure))
          return yield* Effect.fail(yield* Deferred.await(operationFailure))
        if (yield* Deferred.isDone(hostExitFailure))
          return yield* Effect.fail(yield* Deferred.await(hostExitFailure))
        if (Exit.isFailure(settlement))
          return yield* Effect.failCause(settlement.cause)
        return settlement.value
      })
    const settle = () =>
      Effect.gen(function* () {
        const settled = yield* Effect.exit(settleWithFailure())
        const finalizeExit = yield* Effect.exit(
          finalizeReplay(
            Exit.isFailure(settled)
              ? {
                  status: "fail",
                  failure: ReplayRecorder.exitFailure(settled.cause),
                  cause: settled.cause,
                }
              : { status: "pass" },
          ),
        )
        if (Exit.isFailure(settled) && Exit.isFailure(finalizeExit))
          return yield* Effect.failCause(
            Cause.combine(settled.cause, finalizeExit.cause),
          )
        if (Exit.isFailure(settled)) return yield* Effect.failCause(settled.cause)
        if (Exit.isFailure(finalizeExit))
          return yield* Effect.failCause(finalizeExit.cause)
        return yield* withReplay(settled.value, finalizeExit.value)
      })
    return {
      context,
      failure: Effect.raceFirst(prepared.failure, Deferred.await(hostExitFailure)),
      operationFailure,
      settleBase: () => settleBase,
      finalizeReplay,
      withReplay,
      settle,
    }
  })

const layer = Layer.merge(SimulationConnector.layer, NodeServices.layer)

const makeManaged = <const HS extends Hosts, Net extends boolean = false>(
  options: Options<HS, Net>,
  runnerOptions?: RunnerOptions,
) => makeWithServices(options, runnerOptions).pipe(Effect.provide(layer))

export function make<const HS extends Hosts, Net extends boolean = false>(
  options: MakeOptions<HS, Net>,
): Effect.Effect<HostsDriver<HS, Net>, HostsError, Scope.Scope> {
  const { export: exports, ...scriptOptions } = options
  return makeManaged(
    scriptOptions as Options<HS, Net>,
    exports === undefined ? undefined : { export: exports },
  ).pipe(
    Effect.map(({ context, settle }) => ({ ...context, settle })),
  )
}

type HostsProgram<HS extends Hosts, A, E, R, Net extends boolean = false> = (
  context: HostsContext<HS, Net>,
) => Effect.Effect<A, E, R>

const runHostsReport = <const HS extends Hosts, A, E, R, Net extends boolean = false>(
  options: Options<HS, Net>,
  program: HostsProgram<HS, A, E, R, Net>,
  runnerOptions?: RunnerOptions,
): Effect.Effect<
  { readonly value: A; readonly report: RunReport },
  E | HostsError | HostsSettleError,
  R
> =>
  Effect.scoped(
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const runtime = yield* makeManaged(options, runnerOptions)
        const useExit = yield* Effect.exit(
          restore(
            Effect.raceFirst(
              program(runtime.context),
              Effect.raceFirst(
                runtime.failure,
                Deferred.await(runtime.operationFailure),
              ),
            ),
          ),
        )
        const settlement = yield* Effect.exit(
          Effect.gen(function* () {
            const settledExit = yield* Effect.exit(runtime.settleBase())
            const failedExit = Exit.isFailure(useExit)
              ? useExit
              : Exit.isFailure(settledExit)
                ? settledExit
                : undefined
            const finalizeExit = yield* Effect.exit(
              runtime.finalizeReplay(
                failedExit === undefined
                  ? { status: "pass" }
                  : {
                      status: "fail",
                      failure: ReplayRecorder.exitFailure(failedExit.cause),
                      cause: failedExit.cause,
                    },
              ),
            )
            if (Exit.isFailure(settledExit) && Exit.isFailure(finalizeExit))
              return yield* Effect.failCause(
                Cause.combine(settledExit.cause, finalizeExit.cause),
              )
            if (Exit.isFailure(settledExit))
              return yield* Effect.failCause(settledExit.cause)
            if (Exit.isFailure(finalizeExit))
              return yield* Effect.failCause(finalizeExit.cause)
            return yield* runtime.withReplay(settledExit.value, finalizeExit.value)
          }),
        )
        if (Exit.isFailure(useExit) && Exit.isFailure(settlement))
          return yield* Effect.failCause(
            Cause.combine(useExit.cause, settlement.cause),
          )
        if (Exit.isFailure(useExit)) return yield* Effect.failCause(useExit.cause)
        if (Exit.isFailure(settlement))
          return yield* Effect.failCause(settlement.cause)
        return { value: useExit.value, report: settlement.value }
      }),
    ),
  )

export function useReport<const HS extends Hosts, A, E, R, Net extends boolean = false>(
  options: Options<HS, Net>,
  program: HostsProgram<HS, A, E, R, Net>,
  runnerOptions?: RunnerOptions,
): Effect.Effect<
  { readonly value: A; readonly report: RunReport },
  E | HostsError | HostsSettleError,
  R
> {
  return runHostsReport(options, program, runnerOptions)
}

const runHosts = <const HS extends Hosts, A, E, R, Net extends boolean = false>(
  options: Options<HS, Net>,
  program: HostsProgram<HS, A, E, R, Net>,
) => runHostsReport(options, program).pipe(Effect.map(({ value }) => value))

export function use<const HS extends Hosts, A, E, R, Net extends boolean = false>(
  options: Options<HS, Net>,
  program: HostsProgram<HS, A, E, R, Net>,
): Effect.Effect<A, E | HostsError | HostsSettleError, R> {
  return runHosts(options, program)
}

export { OpenCodeDriverError } from "./error.js"
export { RuneLaunchError } from "./rune.js"
export {
  LlmCallError,
  LlmControllerError,
  LlmModeError,
  LlmSettlementError,
} from "./llm-controller.js"
export { HostError } from "../host/types.js"
export type {
  Host,
  Hosts,
  HostsContext,
  HostsDriver,
  HostsError,
  HostsSettleError,
} from "../host/types.js"
export { gui } from "../host/gui.js"
export { llm } from "../host/llm.js"
export { tool } from "../host/tool.js"
export { tui } from "../host/tui.js"
export {
  UiCapabilityError,
  UiElementAmbiguousError,
  UiNodeAmbiguousError,
  UiPredicateError,
  UiPressError,
  UiScreenshotError,
  UiTimeoutError,
  UiWaitOptionsError,
  UiWaitTimeoutError,
} from "./ui.js"
export { SimulationRequestError } from "../simulation/rpc.js"
export {
  SimulationCompatibilityError,
  SimulationConnectionError,
} from "../simulation/connector.js"
export type {
  CompatibilityPolicy,
  EndpointCompatibility,
} from "../simulation/connector.js"
export {
  FileSystemError,
  ReplayArchiveError,
  ReplayStoreError,
  RpcClientError,
  ToolControlError,
  ToolFailure,
  ToolLifecycleError,
} from "../errors.js"
export type { Recording } from "./client.js"
export type { ExportKind } from "./runner-options.js"
export type { NetworkConditions } from "./network.js"
export type { Target as OpenCodeTarget } from "./server.js"
export type { OpenCode } from "./opencode.js"
export type { ImageUi, ScreenshotError, TerminalUi, Ui } from "./ui.js"
export type {
  Project,
  ProjectFileSystem,
  Setup,
  SetupContext,
} from "../project.js"
export * from "./report.js"
