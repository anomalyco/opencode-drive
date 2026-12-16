import { basename, join } from "node:path"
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
import { createScriptFileSystem } from "../script/filesystem.js"
import { hasGitMetadata } from "../script/project.js"
import type {
  OpenCodeConfig,
  OpenCodeTuiConfig,
  Project,
  Setup,
} from "../project.js"
import * as OpenCodeTui from "./client.js"
import type * as OpenCodeSdk from "./opencode.js"
import packageJson from "../../package.json" with { type: "json" }
import * as ReplayRecorder from "../replay/recorder.js"
import * as ReplayStore from "../replay/store.js"
import { error, type OpenCodeDriverError } from "./error.js"
import type * as LlmController from "./llm-controller.js"
import type {
  LlmControllerError,
  LlmSettlementError,
} from "./llm-controller.js"
import type * as OpenCodeNetwork from "./network.js"
import * as OpenCodeProject from "./project.js"
import * as PreparedDriver from "./prepared.js"
import * as SharedEffect from "./shared.js"
import * as OpenCodeServer from "./server.js"
import * as OpenCodeUi from "./ui.js"
import type { Llm } from "./llm.js"
import { decodeRunReport, type RunReport } from "./report.js"
import * as ToolController from "../tool/controller.js"
import type * as Tool from "../tool/index.js"
import { guardTimeout, makeAct } from "../host/act.js"
import { makeEnvironment } from "../host/env.js"
import { isLlmHost, llmOptionsOf } from "../host/llm.js"
import { bindToolHosts } from "../host/tool.js"
import {
  noopRecorder,
  type Host,
  type Hosts,
  type HostsContext,
  type HostsDriver,
  type HostsError,
  type HostsSettleError,
  type NoReservedHostKeys,
  type QueryContext,
  type StepRecorder,
} from "../host/types.js"

export interface Options {
  readonly project?: Project
  readonly config?: OpenCodeConfig
  readonly tuiConfig?: OpenCodeTuiConfig
  readonly setup?: Setup
  readonly tools?: Tool.Configuration
  readonly tui?: OpenCodeTui.TuiOptions
  readonly opencode?: OpenCodeServer.Target
  /** Routes every launched TUI through a controllable chaos network proxy. */
  readonly network?: boolean
  /** Simulated LLM timeouts, e.g. a longer settlementTimeout for hang scenarios. */
  readonly llm?: LlmController.Options
  readonly keepArtifacts?: boolean
}

export interface HostsOptions<HS extends Hosts, Net extends boolean = false> extends Omit<Options, "tui" | "tools" | "network"> {
  readonly hosts: HS & NoReservedHostKeys<HS>
  /** Enables the chaos network controls and exposes `ctx.network`. */
  readonly network?: Net
  /** Step recorder for host actions and observations. Defaults to a replay recorder. */
  readonly recorder?: StepRecorder
  /** Records replay-v1 to the instance media directory. Defaults to true. */
  readonly replay?: boolean
}

export interface Driver {
  /** Generated SDK client connected to this driver's private OpenCode service. */
  readonly opencode: OpenCodeSdk.OpenCode
  readonly tui: OpenCodeTui.Tui
  /** Convenience alias for the primary TUI's UI. */
  readonly ui: OpenCodeUi.TerminalUi
  readonly llm: Llm
  /** Chaos network controls. Operations require the network option. */
  readonly network: OpenCodeNetwork.Network
  /** Runtime controls for tools declared by name in the driver options. */
  readonly tools: Tool.Controls
  readonly tuis: OpenCodeTui.Tuis
  readonly artifacts: string
  /** The isolated project directory OpenCode runs in. */
  readonly directory: string
  /**
   * Variables that point another process, such as `opencode run` or an SDK
   * client using service discovery, at this driver's isolated OpenCode.
   * Spread them over `process.env` when spawning.
   */
  readonly environment: Readonly<Record<string, string>>
  /** Validates queued LLM work, stops TUIs, and exports recordings. */
  readonly settle: () => Effect.Effect<
    RunReport,
    | LlmControllerError
    | LlmSettlementError
    | OpenCodeDriverError
    | OpenCodeUi.OperationError
  >
}

const makeWithServices = Effect.fn("OpenCodeDriver.makeWithServices")(
  function* (options: Options = {}) {
    const target = OpenCodeServer.resolveTarget(options.opencode)
    const toolController = yield* ToolController.make(options.tools)
    const project = yield* OpenCodeProject.make({
      project: options.project,
      config: options.config,
      tui: options.tuiConfig,
      setup: ToolController.composeSetup(toolController, options.setup),
      keepArtifacts: options.keepArtifacts,
    })
    const instance = yield* OpenCodeInstance.make({
      artifacts: project.artifacts,
      directory: project.directory,
      name: `library-${crypto.randomUUID().slice(0, 12)}`,
      command: target.command,
      dev: target.dev,
      env: target.env,
      network: options.network,
      visible: target.visible,
    }, toolController).pipe(Effect.mapError((cause) => error("server.prepare", cause)))
    const prepared = yield* PreparedDriver.makeWithServices(instance, {
      visible: target.visible,
      tui: options.tui,
      artifactsRetained: options.keepArtifacts ?? false,
      compatibility: target.compatibility,
      ...(options.llm === undefined ? {} : { llm: options.llm }),
    })
    if (prepared.driver === undefined)
      return yield* Effect.die(
        new Error("automatic driver did not launch a TUI"),
      )
    return { driver: prepared.driver, failure: prepared.failure }
  },
)

type MakeWithServices = ReturnType<typeof makeWithServices>
const layer = Layer.merge(SimulationConnector.layer, NodeServices.layer)

const makeManaged = (
  options: Options = {},
): Effect.Effect<
  Effect.Success<MakeWithServices>,
  Effect.Error<MakeWithServices>,
  Scope.Scope
> =>
  makeWithServices(options).pipe(
    Effect.provide(layer),
  )

const isHostsOptions = (
  options: Options | HostsOptions<Hosts, boolean> | undefined,
): options is HostsOptions<Hosts, boolean> =>
  options !== undefined &&
  "hosts" in options &&
  (options as { readonly hosts?: unknown }).hosts !== undefined

const makeHostsWithServices = <const HS extends Hosts, Net extends boolean = false>(
  options: HostsOptions<HS, Net>,
) =>
  Effect.gen(function* () {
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
    const declaredEntries = Object.entries(options.hosts) as Array<
      [string, Host<any, any, any, any, any, any>]
    >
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
    const project = yield* OpenCodeProject.make({
      project: options.project,
      config: options.config,
      tui: options.tuiConfig,
      setup: ToolController.composeSetup(toolHosts.controller, options.setup),
      keepArtifacts: options.keepArtifacts,
      prepare: entries.flatMap(([hostId, host]) =>
        host.prepare === undefined
          ? []
          : [{ hostId, prepare: host.prepare }],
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
      visible: target.visible,
    }, toolHosts.controller).pipe(
      Effect.mapError((cause) => error("server.prepare", cause)),
    )
    const prepared = yield* PreparedDriver.makeWithServices(instance, {
      visible: target.visible,
      launch: "manual",
      artifactsRetained: options.keepArtifacts ?? false,
      compatibility: target.compatibility,
      ...(llmOptions === undefined ? {} : { llm: llmOptions }),
    })
    let recorder: StepRecorder = options.recorder ?? noopRecorder
    let replayRecorder: ReplayRecorder.ReplayRecorder | undefined
    if (options.recorder === undefined && options.replay !== false) {
      const media = yield* instance.media
      const store = yield* ReplayStore.make(join(media, "replay"), {
        id: basename(instance.artifacts),
        source: { tool: "drive", version: packageJson.version },
        hosts: [],
      }).pipe(Effect.mapError((cause) => error("replay.init", cause)))
      const created = yield* ReplayRecorder.make(store, { deferBoot: true })
      replayRecorder = created
      recorder = created as unknown as StepRecorder
    }
    const activeReplayRecorder = replayRecorder
    const finalizeReplay = (
      input?: ReplayRecorder.FinalizeInput,
    ): Effect.Effect<string | undefined, OpenCodeDriverError> =>
      activeReplayRecorder === undefined
        ? Effect.succeed<string | undefined>(undefined)
        : activeReplayRecorder.finalize(input).pipe(
            Effect.mapError((cause) => error("replay.finalize", cause)),
            Effect.map((path) => path as string),
          )
    const withReplay = (
      report: RunReport,
      replay: string | undefined,
    ): Effect.Effect<RunReport, OpenCodeDriverError> =>
      replay === undefined
        ? Effect.succeed(report)
        : decodeRunReport({ ...report, replay }).pipe(
            Effect.mapError((cause) => error("report.make", cause)),
          )
    if (activeReplayRecorder !== undefined)
      yield* Effect.addFinalizer((exit) =>
        activeReplayRecorder
          .finalize(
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
          )
          .pipe(Effect.ignore, Effect.asVoid),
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
      network: prepared.network,
      guard,
      reportUnexpectedExit: (hostId, status) =>
        Deferred.fail(
          hostExitFailure,
          error(
            "tui.exit",
            `OpenCode TUI "${hostId}" exited with status ${status}`,
          ),
        ).pipe(Effect.asVoid),
    })
    yield* toolHosts.bindControls(prepared.tools)
    const opencode = (yield* controller.startServer()) as OpenCodeSdk.OpenCode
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
        const recordingsExit = yield* Effect.exit(controller.settleRecordings())
        const toolsExit = yield* Effect.exit(toolHosts.settle())
        const settled = Exit.asVoidAll([
          baseExit,
          stopExit,
          recordingsExit,
          toolsExit,
        ])
        if (Exit.isFailure(settled)) return yield* Effect.failCause(settled.cause)
        if (
          Exit.isFailure(baseExit) ||
          Exit.isFailure(stopExit) ||
          Exit.isFailure(recordingsExit) ||
          Exit.isFailure(toolsExit)
        )
          return yield* Effect.die(new Error("unreachable settlement result"))
        const base = baseExit.value
        const hostRecordings = recordingsExit.value
        const recordings = [
          ...new Set([...base.recordings, ...hostRecordings]),
        ]
        const compatibility = [
          ...base.compatibility,
          ...controller.compatibility(),
        ]
        return yield* decodeRunReport({
          artifacts: base.artifacts,
          retained: base.retained,
          recordings,
          compatibility,
        }).pipe(Effect.mapError((cause) => error("report.make", cause)))
      }),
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
      }) as Effect.Effect<RunReport, HostsSettleError>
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
      }) as Effect.Effect<RunReport, HostsSettleError>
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

const makeHostsManaged = <const HS extends Hosts, Net extends boolean = false>(
  options: HostsOptions<HS, Net>,
) =>
  makeHostsWithServices(options).pipe(Effect.provide(layer))

export function make<const HS extends Hosts, Net extends boolean = false>(
  options: HostsOptions<HS, Net>,
): Effect.Effect<HostsDriver<HS, Net>, HostsError, Scope.Scope>
export function make(
  options?: Options,
): Effect.Effect<
  Driver,
  Effect.Error<ReturnType<typeof makeManaged>>,
  Scope.Scope
>
export function make(options?: Options | HostsOptions<Hosts, boolean>) {
  if (isHostsOptions(options)) {
    return makeHostsManaged(options).pipe(
      Effect.map(({ context, settle }) => ({ ...context, settle })),
    )
  }
  return makeManaged(options).pipe(Effect.map(({ driver }) => driver))
}

type Program<A, E, R> = (
  driver: Driver,
) => Effect.Effect<A, E, R>

type HostsProgram<HS extends Hosts, A, E, R, Net extends boolean = false> = (
  context: HostsContext<HS, Net>,
) => Effect.Effect<A, E, R>

const runReport = <A, E, R>(
  options: Options,
  f: Program<A, E, R>,
) =>
  Effect.scoped(
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const { driver, failure } = yield* makeManaged(options)
        const useExit = yield* Effect.exit(
          restore(Effect.raceFirst(f(driver), failure)),
        )
        const settlement = yield* Effect.exit(driver.settle())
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

const runHostsReport = <const HS extends Hosts, A, E, R, Net extends boolean = false>(
  options: HostsOptions<HS, Net>,
  program: HostsProgram<HS, A, E, R, Net>,
): Effect.Effect<
  { readonly value: A; readonly report: RunReport },
  E | HostsError | HostsSettleError,
  R
> =>
  Effect.scoped(
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const runtime = yield* makeHostsManaged(options)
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
  options: HostsOptions<HS, Net>,
  program: HostsProgram<HS, A, E, R, Net>,
): Effect.Effect<
  { readonly value: A; readonly report: RunReport },
  E | HostsError | HostsSettleError,
  R
>
export function useReport<A, E, R>(
  f: Program<A, E, R>,
): ReturnType<typeof runReport<A, E, R>>
export function useReport<A, E, R>(
  options: Options,
  f: Program<A, E, R>,
): ReturnType<typeof runReport<A, E, R>>
export function useReport(
  optionsOrProgram:
    | Options
    | HostsOptions<Hosts, boolean>
    | Program<unknown, unknown, unknown>
    | HostsProgram<Hosts, unknown, unknown, unknown, boolean>,
  program?: Program<unknown, unknown, unknown> | HostsProgram<Hosts, unknown, unknown, unknown, boolean>,
): Effect.Effect<
  { readonly value: unknown; readonly report: RunReport },
  unknown,
  unknown
> {
  if (typeof optionsOrProgram === "function")
    return runReport({}, optionsOrProgram as Program<unknown, unknown, unknown>)
  if (program === undefined)
    return Effect.die(new Error("OpenCodeDriver.useReport requires a program"))
  if (isHostsOptions(optionsOrProgram))
    return runHostsReport(
      optionsOrProgram,
      program as HostsProgram<Hosts, unknown, unknown, unknown, boolean>,
    )
  return runReport(
    optionsOrProgram,
    program as Program<unknown, unknown, unknown>,
  )
}

const run = <A, E, R>(options: Options, program: Program<A, E, R>) =>
  runReport(options, program).pipe(Effect.map(({ value }) => value))

const runHosts = <const HS extends Hosts, A, E, R, Net extends boolean = false>(
  options: HostsOptions<HS, Net>,
  program: HostsProgram<HS, A, E, R, Net>,
) => runHostsReport(options, program).pipe(Effect.map(({ value }) => value))

export function use<const HS extends Hosts, A, E, R, Net extends boolean = false>(
  options: HostsOptions<HS, Net>,
  program: HostsProgram<HS, A, E, R, Net>,
): Effect.Effect<A, E | HostsError | HostsSettleError, R>
export function use<A, E, R>(
  f: Program<A, E, R>,
): ReturnType<typeof run<A, E, R>>
export function use<A, E, R>(
  options: Options,
  f: Program<A, E, R>,
): ReturnType<typeof run<A, E, R>>
export function use(
  optionsOrProgram:
    | Options
    | HostsOptions<Hosts, boolean>
    | Program<unknown, unknown, unknown>
    | HostsProgram<Hosts, unknown, unknown, unknown, boolean>,
  program?: Program<unknown, unknown, unknown> | HostsProgram<Hosts, unknown, unknown, unknown, boolean>,
): Effect.Effect<unknown, unknown, unknown> {
  if (typeof optionsOrProgram === "function")
    return run({}, optionsOrProgram as Program<unknown, unknown, unknown>)
  if (program === undefined)
    return Effect.die(new Error("OpenCodeDriver.use requires a program"))
  if (isHostsOptions(optionsOrProgram))
    return runHosts(
      optionsOrProgram,
      program as HostsProgram<Hosts, unknown, unknown, unknown, boolean>,
    )
  return run(
    optionsOrProgram,
    program as Program<unknown, unknown, unknown>,
  )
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
export type {
  Recording,
  Tui,
  TuiLaunchError,
  TuiOptions,
  Tuis,
} from "./client.js"
export type { Llm } from "./llm.js"
export type { Network, NetworkConditions } from "./network.js"
export type { Target as OpenCodeTarget } from "./server.js"
export type { OpenCode } from "./opencode.js"
export type { ImageUi, ScreenshotError, TerminalUi, Ui } from "./ui.js"
export type { RuneOptions } from "./rune.js"
export type {
  Project,
  ProjectFileSystem,
  Setup,
  SetupContext,
} from "../project.js"
export * from "./report.js"
