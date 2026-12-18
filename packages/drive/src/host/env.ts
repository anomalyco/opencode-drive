import { mkdir } from "node:fs/promises"
import { join } from "node:path"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Option from "effect/Option"
import * as Ref from "effect/Ref"
import * as Scope from "effect/Scope"
import { error as driverError, type OpenCodeDriverError } from "../driver/error.js"
import type * as LlmController from "../driver/llm-controller.js"
import type { Network as OpenCodeNetworkService, NetworkConditions } from "../driver/network.js"
import type * as OpenCodeInstance from "../instance/runtime.js"
import type * as OpenCodeSdk from "../driver/opencode.js"
import type { ExportKind } from "../driver/runner-options.js"
import type { ReplayStoreError } from "../replay/store.js"
import type {
  CompatibilityPolicy,
  EndpointCompatibility,
} from "../simulation/connector.js"
import type { HostSlot } from "./act.js"
import {
  HostError,
  type EnvError,
  type Host,
  type HostContext,
  type HostRecordingHandle,
  type QueryContext,
  type StepRecorder,
  type UnexpectedHostExit,
} from "./types.js"

export interface EnvironmentHostSlot extends HostSlot {
  readonly id: string
  readonly scopes: Ref.Ref<Option.Option<Scope.Closeable>>
  current: unknown
  readonly queries: Map<unknown, Record<string, unknown>>
}

type BoundActRuntime = (
  op: string,
  ...args: unknown[]
) => Effect.Effect<unknown, unknown>

export interface EnvironmentOptions {
  readonly hosts: ReadonlyArray<{
    readonly id: string
    readonly host: Host<any, any, any, any, any, any>
  }>
  readonly instance: OpenCodeInstance.Instance
  readonly parentScope: Scope.Scope
  readonly artifacts: string
  readonly compatibility: CompatibilityPolicy
  readonly llm: LlmController.Controller
  readonly recorder: StepRecorder
  readonly exports: ReadonlyArray<ExportKind>
  readonly server: {
    readonly launch: () => Effect.Effect<OpenCodeSdk.OpenCode, EnvError>
    readonly kill: () => Effect.Effect<void, EnvError>
  }
  readonly markVideoStart?: (hostId: string) => Effect.Effect<string, ReplayStoreError>
  readonly network: OpenCodeNetworkService
  readonly guard?: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
  readonly reportUnexpectedExit?: (exit: UnexpectedHostExit) => Effect.Effect<void>
}

export interface EnvironmentController {
  readonly slots: ReadonlyMap<string, EnvironmentHostSlot>
  readonly act: (op: string, args: unknown) => Effect.Effect<unknown, EnvError>
  readonly startServer: () => Effect.Effect<OpenCodeSdk.OpenCode, EnvError>
  readonly startAuto: () => Effect.Effect<void, HostError | ReplayStoreError>
  readonly stopAll: () => Effect.Effect<void>
  readonly hostApi: (
    id: string,
    boundAct: BoundActRuntime,
    queryContext: QueryContext,
  ) => unknown
  readonly settleRecordings: () => Effect.Effect<{
    readonly paths: ReadonlyArray<string>
    readonly videos: ReadonlyArray<SettledRecording>
    readonly exit: Exit.Exit<void, OpenCodeDriverError>
  }>
  readonly compatibility: () => ReadonlyArray<EndpointCompatibility>
  readonly recordings: () => ReadonlyArray<HostRecordingHandle>
}

/** One host recording after its finish() produced the final MP4 path. */
export interface SettledRecording {
  readonly host: string
  readonly path: string
  readonly timeline?: string
  readonly mime?: string
  readonly tStartNs?: string
  readonly durationMs?: number
  readonly trimmedStartMs?: number
}

function messageOf(cause: unknown): string {
  if (cause instanceof Error) return cause.message
  if (typeof cause === "object" && cause !== null && "message" in cause) {
    const message = (cause as { readonly message: unknown }).message
    if (typeof message === "string") return message
  }
  return String(cause)
}

function hostError(host: string, reason: HostError["reason"], message: string) {
  return new HostError({ host, reason, message })
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const isNetworkConditions = (value: unknown): value is NetworkConditions => {
  if (!isRecord(value)) return false
  for (const key of ["latencyMs", "jitterMs"]) {
    if (key in value && value[key] !== undefined && typeof value[key] !== "number")
      return false
  }
  for (const key of ["blackhole", "refuseNew"]) {
    if (key in value && value[key] !== undefined && typeof value[key] !== "boolean")
      return false
  }
  return true
}

export const makeEnvironment = Effect.fn("Hosts.makeEnvironment")(function* (
  options: EnvironmentOptions,
) {
  const compatibilities: EndpointCompatibility[] = []
  const recorded: Array<{ readonly host: string; readonly handle: HostRecordingHandle }> = []
  const serverRunning = yield* Ref.make(false)
  const slots = new Map<string, EnvironmentHostSlot>()
  for (const { id, host } of options.hosts) {
    slots.set(id, {
      id,
      host,
      instances: yield* Ref.make<Option.Option<unknown>>(Option.none()),
      scopes: yield* Ref.make<Option.Option<Scope.Closeable>>(Option.none()),
      current: undefined,
      queries: new Map(),
    })
  }

  const stopSlot = (
    slot: EnvironmentHostSlot,
  ): Effect.Effect<void, HostError | ReplayStoreError> =>
    Effect.gen(function* () {
      const current = yield* Ref.get(slot.instances)
      if (Option.isNone(current))
        return yield* Effect.fail(
          hostError(slot.id, "not-open", `host "${slot.id}" is not open`),
        )
      yield* Ref.set(slot.instances, Option.none())
      slot.queries.delete(current.value)
      slot.current = undefined
      const scope = yield* Ref.get(slot.scopes)
      yield* Ref.set(slot.scopes, Option.none())
      const stopExit = yield* Effect.exit(slot.host.stop(current.value))
      yield* (Option.isSome(scope)
        ? Scope.close(scope.value, Exit.void)
        : Effect.void)
      const unregisterExit = yield* Effect.exit(
        options.recorder.unregister(slot.id),
      )
      if (Exit.isFailure(stopExit))
        return yield* Effect.failCause(stopExit.cause)
      if (Exit.isFailure(unregisterExit))
        return yield* Effect.failCause(unregisterExit.cause)
      return undefined
    })

  const startSlot = (
    slot: EnvironmentHostSlot,
    requireManual: boolean,
  ): Effect.Effect<void, HostError | ReplayStoreError> =>
    Effect.gen(function* () {
      if (requireManual) {
        if (!slot.host.lifecycle)
          return yield* Effect.fail(
            hostError(
              slot.id,
              "not-lifecycle",
              `host "${slot.id}" has no lifecycle`,
            ),
          )
        if (slot.host.open !== "manual")
          return yield* Effect.fail(
            hostError(
              slot.id,
              "not-lifecycle",
              `host "${slot.id}" opens automatically and cannot be started by the environment`,
            ),
          )
      }
      const existing = yield* Ref.get(slot.instances)
      if (Option.isSome(existing))
        return yield* Effect.fail(
          hostError(slot.id, "already-open", `host "${slot.id}" is already open`),
        )
      const directory = join(options.artifacts, "hosts", slot.id)
      const scope = yield* Scope.fork(options.parentScope)
      const context: HostContext = {
        hostId: slot.id,
        instance: options.instance,
        directory,
        compatibility: options.compatibility,
        llm: options.llm,
        recorder: options.recorder,
        exports: options.exports,
        ...(options.markVideoStart === undefined
          ? {}
          : { markVideoStart: () => options.markVideoStart!(slot.id) }),
        reportCompatibility: (compatibility) => {
          compatibilities.push(compatibility)
        },
        addRecording: (recording) => {
          recorded.push({ host: slot.id, handle: recording })
        },
        ...(options.reportUnexpectedExit === undefined
          ? {}
          : { reportUnexpectedExit: options.reportUnexpectedExit }),
      }
      const started = yield* Effect.tryPromise({
        try: () => mkdir(directory, { recursive: true }),
        catch: (cause) =>
          hostError(
            slot.id,
            "start-failed",
            `failed to create host directory: ${messageOf(cause)}`,
          ),
      }).pipe(
        Effect.andThen(slot.host.start(context)),
        Effect.mapError((cause) =>
          cause instanceof HostError
            ? cause
            : hostError(slot.id, "start-failed", messageOf(cause)),
        ),
        Effect.provideService(Scope.Scope, scope),
        Effect.onError(() => Scope.close(scope, Exit.void)),
      )
      yield* Ref.set(slot.instances, Option.some(started))
      yield* Ref.set(slot.scopes, Option.some(scope))
      slot.current = started
      const meta = {
        kind: slot.host.kind,
        ...(slot.host.surface === undefined ? {} : { surface: slot.host.surface }),
        ...(slot.host.meta === undefined ? {} : { meta: slot.host.meta }),
      }
      if (slot.host.observe === undefined)
        yield* options.recorder.register(slot.id, meta)
      else {
        const observe = slot.host.observe(started)
        yield* options.recorder.register(
          slot.id,
          meta,
          options.guard === undefined ? observe : options.guard(observe),
        )
      }
      return undefined
    })

  const startServer = (): Effect.Effect<OpenCodeSdk.OpenCode, EnvError> =>
    Effect.gen(function* () {
      if (yield* Ref.get(serverRunning))
        return yield* Effect.fail(
          hostError("server", "already-open", 'host "server" is already running'),
        )
      const launched = yield* options.server.launch()
      yield* Ref.set(serverRunning, true)
      return launched
    })

  const stopServer = (): Effect.Effect<void, EnvError> =>
    Effect.gen(function* () {
      if (!(yield* Ref.get(serverRunning)))
        return yield* Effect.fail(
          hostError("server", "not-open", 'host "server" is not running'),
        )
      yield* options.server.kill()
      yield* Ref.set(serverRunning, false)
      return undefined
    })

  const readTarget = (
    op: string,
    args: unknown,
  ): Effect.Effect<string, HostError> => {
    if (typeof args === "object" && args !== null && "host" in args) {
      const target = args.host
      if (typeof target === "string") return Effect.succeed(target)
    }
    return Effect.fail(
      hostError(
        "env",
        "unknown-op",
        `env ${op} requires args { host: string }`,
      ),
    )
  }

  const act = (op: string, args: unknown): Effect.Effect<unknown, EnvError> =>
    Effect.gen(function* () {
      switch (op) {
        case "start": {
          const target = yield* readTarget(op, args)
          if (target === "server") {
            yield* startServer().pipe(Effect.asVoid)
            return undefined
          }
          const slot = slots.get(target)
          if (slot === undefined)
            return yield* Effect.fail(
              hostError(target, "not-open", `host "${target}" is not declared`),
            )
          yield* startSlot(slot, true)
          return undefined
        }
        case "stop": {
          const target = yield* readTarget(op, args)
          if (target === "server") {
            yield* stopServer()
            return undefined
          }
          const slot = slots.get(target)
          if (slot === undefined)
            return yield* Effect.fail(
              hostError(target, "not-open", `host "${target}" is not declared`),
            )
          if (!slot.host.lifecycle)
            return yield* Effect.fail(
              hostError(
                target,
                "not-lifecycle",
                `host "${target}" has no lifecycle`,
              ),
            )
          yield* stopSlot(slot)
          return undefined
        }
        case "restart": {
          const target = yield* readTarget(op, args)
          if (target !== "server")
            return yield* Effect.fail(
              hostError(
                "env",
                "unknown-op",
                `env restart only supports host "server"`,
              ),
            )
          yield* stopServer()
          yield* startServer().pipe(Effect.asVoid)
          return undefined
        }
        case "network":
          if (!isNetworkConditions(args))
            return yield* Effect.fail(
              hostError(
                "env",
                "unknown-op",
                "env network requires network conditions",
              ),
            )
          yield* options.network.set(args)
          return undefined
        case "cut":
          return yield* options.network.killConnections()
        case "heal":
          yield* options.network.clear()
          return undefined
        default:
          return yield* Effect.fail(
            hostError("env", "unknown-op", `env does not support op "${op}"`),
          )
      }
    })

  const startAuto = Effect.fn("Hosts.startAuto")(function* () {
    yield* Effect.forEach(
      Array.from(slots.values()),
      (slot) =>
        slot.host.open === "auto"
          ? startSlot(slot, false).pipe(Effect.asVoid)
          : Effect.void,
      { discard: true },
    )
  })

  const stopAll = Effect.fn("Hosts.stopAll")(function* () {
    yield* Effect.forEach(
      Array.from(slots.values()),
      (slot) =>
        Effect.gen(function* () {
          const current = yield* Ref.get(slot.instances)
          if (Option.isNone(current)) return
          yield* stopSlot(slot).pipe(
            Effect.catchCause((cause) =>
              Effect.logError(`failed to stop host "${slot.id}"`, cause),
            ),
          )
        }),
      { discard: true },
    )
  })

  const applyGuard = (result: unknown) =>
    Effect.isEffect(result) && options.guard !== undefined
      ? options.guard(result)
      : result

  const asEffect = (result: unknown) =>
    Effect.isEffect(result)
      ? result
      : Effect.die(new Error("host method did not return an Effect"))

  const cachedQueries = (
    slot: EnvironmentHostSlot,
    current: unknown,
    queryContext: QueryContext,
  ): Record<string, unknown> => {
    let cached = slot.queries.get(current)
    if (cached === undefined) {
      const queries: unknown = slot.host.queries(current, queryContext)
      cached = isRecord(queries) ? queries : {}
      slot.queries.set(current, cached)
    }
    return cached
  }

  const resolveCurrent = (
    slot: EnvironmentHostSlot,
  ): Effect.Effect<unknown, HostError> =>
    Effect.flatMap(Ref.get(slot.instances), (current) =>
      Option.isSome(current)
        ? Effect.succeed(current.value)
        : Effect.fail(
            hostError(slot.id, "not-open", `host "${slot.id}" is not open`),
          ),
    )

  const recordingApi = (
    slot: EnvironmentHostSlot,
    queryContext: QueryContext,
  ): unknown => {
    const call = (member: string, args: unknown[]) =>
      Effect.suspend(() =>
        resolveCurrent(slot).pipe(
          Effect.flatMap((current) => {
            const cached = cachedQueries(slot, current, queryContext)
            const recording = cached.recording
            if (!isRecord(recording) || !Object.hasOwn(recording, member))
              return Effect.fail(
                hostError(
                  slot.id,
                  "unknown-op",
                  `host "${slot.id}" does not expose recording.${member}`,
                ),
              )
            const fn: unknown = recording[member]
            if (typeof fn !== "function")
              return Effect.fail(
                hostError(
                  slot.id,
                  "unknown-op",
                  `host "${slot.id}" does not expose recording.${member}`,
                ),
              )
            return asEffect(applyGuard(Reflect.apply(fn, recording, args)))
          }),
        ),
      )
    const current = slot.current
    const names =
      current === undefined
        ? ["mark"]
        : (() => {
            const recording = cachedQueries(slot, current, queryContext).recording
            return typeof recording === "object" && recording !== null
              ? Object.keys(recording)
              : ["mark"]
          })()
    const api: Record<string, unknown> = {}
    for (const name of names)
      api[name] = (...args: unknown[]) => call(name, args)
    return api
  }

  const lazyQuery = (
    slot: EnvironmentHostSlot,
    property: string,
    queryContext: QueryContext,
  ): unknown => {
    if (property === "recording") return recordingApi(slot, queryContext)
    return (...args: unknown[]) =>
      Effect.suspend(() =>
        resolveCurrent(slot).pipe(
          Effect.flatMap((current) => {
            const cached = cachedQueries(slot, current, queryContext)
            const member = Object.hasOwn(cached, property)
              ? cached[property]
              : undefined
            if (typeof member !== "function")
              return Effect.fail(
                hostError(
                  slot.id,
                  "unknown-op",
                  `host "${slot.id}" has no query "${property}"`,
                ),
              )
            return asEffect(applyGuard(Reflect.apply(member, cached, args)))
          }),
        ),
      )
  }

  const hostApi = (
    id: string,
    boundAct: BoundActRuntime,
    queryContext: QueryContext,
  ): unknown => {
    const slot = slots.get(id)
    if (slot === undefined) return {}
    const helpersResult: unknown = Reflect.apply(slot.host.helpers, slot.host, [
      boundAct,
    ])
    const helpers = isRecord(helpersResult) ? helpersResult : {}
    return new Proxy(
      {},
      {
        get(_target, property) {
          if (typeof property !== "string") return undefined
          if (property === "then" || property === "toJSON") return undefined
          if (Object.hasOwn(helpers, property)) return helpers[property]
          return lazyQuery(slot, property, queryContext)
        },
        has(_target, property) {
          if (typeof property !== "string") return false
          if (Object.hasOwn(helpers, property)) return true
          if (property === "recording") return true
          const current = slot.current
          if (current === undefined) return false
          return Object.hasOwn(cachedQueries(slot, current, queryContext), property)
        },
      },
    )
  }

  const settleRecordings = Effect.fn("Hosts.settleRecordings")(function* () {
    const results = yield* Effect.forEach(recorded, (recording) =>
      recording.handle.finish().pipe(
        Effect.mapError((cause) => driverError("recording.finish", cause)),
        Effect.map((finished) =>
          typeof finished === "string"
            ? { path: finished }
            : finished,
        ),
        Effect.tap((finished) =>
          Effect.sync(() => {
            if (finished.durationMs !== undefined)
              recording.handle.durationMs = finished.durationMs
          }),
        ),
        Effect.map((finished) => ({ finished, recording })),
        Effect.exit,
      ),
    )
    const paths: string[] = []
    const videos: SettledRecording[] = []
    for (const result of results) {
      if (!Exit.isSuccess(result)) continue
      const { finished, recording } = result.value
      const path = finished.path
      const durationMs = finished.durationMs ?? recording.handle.durationMs
      paths.push(path)
      videos.push({
        host: recording.host,
        path,
        ...(recording.handle.timeline === undefined
          ? {}
          : { timeline: recording.handle.timeline }),
        ...(recording.handle.mime === undefined
          ? {}
          : { mime: recording.handle.mime }),
        ...(recording.handle.tStartNs === undefined
          ? {}
          : { tStartNs: recording.handle.tStartNs }),
        ...(durationMs === undefined ? {} : { durationMs }),
        ...(finished.trimmedStartMs === undefined
          ? {}
          : { trimmedStartMs: finished.trimmedStartMs }),
      })
    }
    const settled = Exit.asVoidAll(results)
    return {
      paths,
      videos,
      exit: settled,
    }
  })

  return {
    slots,
    act,
    startServer,
    startAuto,
    stopAll,
    hostApi,
    settleRecordings,
    compatibility: () => [...compatibilities],
    recordings: () => recorded.map((recording) => recording.handle),
  } satisfies EnvironmentController
})
