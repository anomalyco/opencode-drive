import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Option from "effect/Option"
import * as Semaphore from "effect/Semaphore"
import type { Terminal } from "../client/protocol.js"
import type {
  Observation as HostObservation,
  RecordedAction,
  StepHandle,
} from "../host/types.js"
import { imageHash, screenHash } from "./hash.js"
import type {
  Action,
  Event,
  Json,
  Observation as ReplayObservation,
  Outcome,
  Step,
} from "./schema.js"
import type { ReplayStoreError, StepPatch, Store } from "./store.js"

export interface ReplayRecorderOptions {
  /** Monotonic clock in milliseconds; defaults to performance.now(). */
  readonly nowMs?: () => number
  /**
   * Defers the boot observation until captureBoot() is called. The driver uses
   * this so auto hosts that register during startup are all present in boot.
   */
  readonly deferBoot?: boolean
}

export interface FinalizeInput {
  readonly status?: "pass" | "fail"
  readonly failure?: unknown
  /** Cause of the uncaught failure, used to attribute failedStep. */
  readonly cause?: Cause.Cause<unknown>
  readonly failedStep?: number
}

export interface ReplayRecorder {
  readonly store: Store
  register(
    hostId: string,
    host: {
      readonly kind: string
      readonly surface?: "terminal" | "image"
      readonly meta?: unknown
    },
    observe?: Effect.Effect<HostObservation, unknown>,
  ): Effect.Effect<void, ReplayStoreError>
  unregister(hostId: string): Effect.Effect<void, ReplayStoreError>
  step<A, E>(
    action: RecordedAction,
    apply: Effect.Effect<A, E>,
  ): Effect.Effect<A, E | ReplayStoreError>
  reserve(
    action: RecordedAction,
  ): Effect.Effect<StepHandle, ReplayStoreError>
  complete(
    handle: StepHandle,
    update: {
      readonly args?: unknown
      readonly status?: string
      readonly error?: unknown
    },
  ): Effect.Effect<void, ReplayStoreError>
  settled(description: string): Effect.Effect<void, ReplayStoreError>
  event(event: {
    readonly host: string
    readonly name: string
    readonly data?: unknown
  }): Effect.Effect<void, ReplayStoreError>
  /** Finalizes replay.json once; later calls return the same path. */
  readonly finalize: (
    input?: FinalizeInput,
  ) => Effect.Effect<string, ReplayStoreError>
  /** Captures boot observations now, after all auto hosts have registered. */
  readonly captureBoot: () => Effect.Effect<void, ReplayStoreError>
  /** The most recent step recorded with a failure, if any. */
  readonly lastFailedStep: () => number | undefined
  /** Number of steps appended so far. */
  readonly stepCount: () => number
}

interface RegisteredHost {
  readonly id: string
  readonly host: {
    readonly kind: string
    readonly surface?: "terminal" | "image"
    readonly meta?: unknown
  }
  readonly observe: Effect.Effect<HostObservation, unknown> | undefined
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/** Converts arbitrary values (including errors) into schema-valid JSON. */
export function sanitizeJson(value: unknown, seen = new WeakSet<object>()): unknown {
  if (value === null || value === undefined) return value
  const kind = typeof value
  if (kind === "string" || kind === "boolean") return value
  if (kind === "number") return Number.isFinite(value) ? value : String(value)
  if (kind === "bigint") return (value as bigint).toString()
  if (kind === "function" || kind === "symbol") return undefined
  if (typeof value !== "object") return String(value)
  if (seen.has(value)) return "[circular]"
  seen.add(value)
  if (value instanceof Uint8Array) return Array.from(value)
  if (value instanceof Date) return value.toISOString()
  if (value instanceof Error) {
    const record: Record<string, unknown> = {}
    const source = value as unknown as Record<string, unknown>
    for (const key of Object.keys(source)) {
      const entry = sanitizeJson(source[key], seen)
      if (entry !== undefined) record[key] = entry
    }
    const tag = (value as { readonly _tag?: unknown })._tag
    if (typeof tag === "string") record._tag = tag
    if (typeof value.name === "string" && value.name.length > 0) record.name = value.name
    if (typeof value.message === "string" && value.message.length > 0)
      record.message = value.message
    return record
  }
  if (Array.isArray(value)) {
    const items: unknown[] = []
    for (const item of value) {
      const entry = sanitizeJson(item, seen)
      items.push(entry === undefined ? null : entry)
    }
    return items
  }
  const record: Record<string, unknown> = {}
  for (const [key, raw] of Object.entries(value)) {
    const entry = sanitizeJson(raw, seen)
    if (entry !== undefined) record[key] = entry
  }
  return record
}

/** Validates a value as replay JSON, dropping undefined optional keys. */
export function toJson(value: unknown): Json {
  if (value === undefined) return null
  const sanitized = sanitizeJson(value)
  if (sanitized === undefined) return null
  return JSON.parse(JSON.stringify(sanitized)) as Json
}

function cleanAction(action: RecordedAction): Action {
  return action.args === undefined
    ? { host: action.host, op: action.op }
    : { host: action.host, op: action.op, args: toJson(action.args) }
}

function mergeMeta(current: unknown, patch: Record<string, unknown>): Json {
  const base = isRecord(current) ? { ...current } : {}
  for (const [key, value] of Object.entries(patch)) {
    if (value !== undefined) base[key] = value
  }
  return toJson(base)
}

export function exitFailure(cause: Cause.Cause<unknown>): unknown {
  const failure = Cause.findErrorOption(cause)
  if (Option.isSome(failure)) return failure.value
  return Cause.squash(cause)
}

const sameFailure = (left: unknown, right: unknown): boolean => {
  if (Object.is(left, right)) return true
  if (typeof left === "number" && typeof right === "number")
    return Number.isNaN(left) && Number.isNaN(right)
  if (
    left !== null &&
    right !== null &&
    typeof left === "object" &&
    typeof right === "object"
  ) {
    const leftRecord = left as Record<string, unknown>
    const rightRecord = right as Record<string, unknown>
    return (
      typeof leftRecord._tag === "string" &&
      leftRecord._tag === rightRecord._tag &&
      leftRecord.message === rightRecord.message
    )
  }
  return false
}

export const make = Effect.fn("ReplayRecorder.make")(function* (
  store: Store,
  options: ReplayRecorderOptions = {},
) {
  const nowMs = options.nowMs ?? (() => performance.now())
  const originNs = Math.round(nowMs() * 1_000_000)
  const nowNs = () =>
    String(Math.max(0, Math.round(nowMs() * 1_000_000) - originNs))
  const lock = yield* Semaphore.make(1)

  const registered = new Map<string, RegisteredHost>()
  const actions = new Map<number, Action>()
  const observations = new Map<number, Record<string, ReplayObservation>>()
  const metas = new Map<number, Json>()
  const eventsByStep = new Map<number, Event[]>()
  const pendingFrames = new Map<number, Map<string, Terminal.CapturedFrame>>()
  const stepFailures = new Map<number, unknown>()
  let bootObserve: Record<string, ReplayObservation> = {}
  let bootEvents: Event[] = []
  let bootMeta: Json | undefined
  let bootCaptured = false
  let bootReady = options.deferBoot !== true
  let lastIndex: number | undefined
  let lastForegroundIndex: number | undefined
  let nextStartSeq = 0
  const startSeqByIndex = new Map<number, number>()
  const settledSteps = new Set<number>()
  let activeForeground: { events: Event[] } | undefined
  let lastFailed: number | undefined
  let finalized: string | undefined

  const observeAllUnlocked = (settled: boolean) =>
    Effect.gen(function* () {
      const observe: Record<string, ReplayObservation> = {}
      const frames = new Map<string, Terminal.CapturedFrame>()
      for (const entry of registered.values()) {
        if (entry.observe === undefined) continue
        const observed = yield* entry.observe.pipe(
          Effect.catchCause(() => Effect.succeed(undefined)),
        )
        if (observed === undefined) continue
        if (observed.kind === "terminal") {
          const frame = observed.frame
          const relative = yield* store.writeFrame(frame)
          frames.set(entry.id, frame)
          observe[entry.id] = {
            frame: relative,
            screenHash: screenHash(frame),
            settled,
          }
        } else {
          const shot = yield* store.writeShot(observed.png, "png")
          observe[entry.id] = {
            screenshot: shot,
            screenHash: imageHash(observed.png),
            ...(observed.snapshot === undefined
              ? {}
              : { snapshot: toJson(observed.snapshot) }),
            settled,
          }
        }
      }
      return { observe, frames }
    })

  const flushPendingUnlocked = Effect.gen(function* () {
    for (const [index, frames] of [...pendingFrames.entries()]) {
      if (frames.size === 0) {
        pendingFrames.delete(index)
        continue
      }
      const current = { ...(observations.get(index) ?? {}) }
      for (const [hostId, frame] of frames) {
        const shot = yield* store.renderShot(frame)
        current[hostId] = { ...(current[hostId] ?? {}), screenshot: shot }
      }
      observations.set(index, current)
      yield* store.updateStep(index, { observe: current })
      pendingFrames.delete(index)
    }
  })

  const writeBootUnlocked = Effect.gen(function* () {
    yield* store.setBoot({
      observe: bootObserve,
      ...(bootEvents.length === 0 ? {} : { events: bootEvents }),
      ...(bootMeta === undefined ? {} : { meta: bootMeta }),
    })
  })

  const ensureBootUnlocked = (force = false) =>
    Effect.gen(function* () {
      if (bootCaptured) return
      if (!bootReady && !force) return
      const { observe } = yield* observeAllUnlocked(true)
      bootObserve = observe
      bootCaptured = true
      yield* writeBootUnlocked
    })

  const captureBoot = () =>
    lock.withPermit(
      Effect.gen(function* () {
        bootReady = true
        yield* ensureBootUnlocked(true)
      }),
    )

  const register = (
    hostId: string,
    host: RegisteredHost["host"],
    observe?: Effect.Effect<HostObservation, unknown>,
  ) =>
    lock.withPermit(
      Effect.gen(function* () {
        registered.set(hostId, {
          id: hostId,
          host: {
            kind: host.kind,
            ...(host.surface === undefined ? {} : { surface: host.surface }),
            ...(host.meta === undefined ? {} : { meta: host.meta }),
          },
          observe,
        })
        yield* store.upsertHost({
          id: hostId,
          kind: host.kind,
          ...(host.surface === undefined ? {} : { surface: host.surface }),
          ...(host.meta === undefined ? {} : { meta: toJson(host.meta) }),
        })
      }),
    )

  const unregister = (hostId: string) =>
    lock.withPermit(
      Effect.sync(() => {
        registered.delete(hostId)
      }),
    )

  const step = <A, E>(
    action: RecordedAction,
    apply: Effect.Effect<A, E>,
  ): Effect.Effect<A, E | ReplayStoreError> =>
    Effect.suspend(() =>
      Effect.gen(function* () {
        yield* lock.withPermit(
          Effect.gen(function* () {
            yield* flushPendingUnlocked
            yield* ensureBootUnlocked()
          }),
        )
        const startSeq = nextStartSeq++
        const tStartNs = nowNs()
        const active = { events: [] as Event[] }
        activeForeground = active
        return yield* Effect.gen(function* () {
          const exit = yield* Effect.exit(apply)
          const tEndNs = nowNs()
          const recordExit = yield* Effect.exit(
            lock.withPermit(
              Effect.gen(function* () {
                let replayError: Cause.Cause<ReplayStoreError> | undefined
                const flushExit = yield* Effect.exit(flushPendingUnlocked)
                if (Exit.isFailure(flushExit)) replayError = flushExit.cause
                let observe: Record<string, ReplayObservation> = {}
                let frames = new Map<string, Terminal.CapturedFrame>()
                if (replayError === undefined) {
                  const observed = yield* Effect.exit(
                    observeAllUnlocked(false),
                  )
                  if (Exit.isSuccess(observed)) {
                    observe = observed.value.observe
                    frames = observed.value.frames
                  } else {
                    replayError = observed.cause
                  }
                }
                const recordedAction = cleanAction(action)
                const events = active.events
                const next: Step = {
                  action: recordedAction,
                  observe,
                  tStartNs,
                  tEndNs,
                  ...(events.length === 0 ? {} : { events: [...events] }),
                  ...(Exit.isFailure(exit)
                    ? { failures: [toJson(exitFailure(exit.cause))] }
                    : {}),
                }
                const index = yield* store.appendStep(next)
                actions.set(index, recordedAction)
                observations.set(index, observe)
                startSeqByIndex.set(index, startSeq)
                if (events.length > 0) eventsByStep.set(index, [...events])
                if (frames.size > 0) pendingFrames.set(index, frames)
                lastIndex = index
                lastForegroundIndex = index
                if (Exit.isFailure(exit)) {
                  stepFailures.set(index, exitFailure(exit.cause))
                  lastFailed = index
                }
                if (replayError !== undefined) {
                  return yield* Effect.failCause(replayError)
                }
              }),
            ),
          )
          if (Exit.isFailure(recordExit)) {
            if (Exit.isFailure(exit))
              return yield* Effect.failCause(
                Cause.combine(exit.cause, recordExit.cause),
              )
            return yield* Effect.failCause(recordExit.cause)
          }
          if (Exit.isSuccess(exit)) return exit.value
          return yield* Effect.failCause(exit.cause)
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (activeForeground === active) activeForeground = undefined
            }),
          ),
        )
      }),
    )

  const reserve = (action: RecordedAction) =>
    lock.withPermit(
      Effect.gen(function* () {
        yield* flushPendingUnlocked
        yield* ensureBootUnlocked()
        const recordedAction = cleanAction(action)
        const startSeq = nextStartSeq++
        const index = yield* store.appendStep({
          action: recordedAction,
          observe: {},
          tStartNs: nowNs(),
        })
        actions.set(index, recordedAction)
        observations.set(index, {})
        startSeqByIndex.set(index, startSeq)
        lastIndex = index
        return { index } satisfies StepHandle
      }),
    )

  const complete = (
    handle: StepHandle,
    update: {
      readonly args?: unknown
      readonly status?: string
      readonly error?: unknown
    },
  ) =>
    lock.withPermit(
      Effect.gen(function* () {
        const existing = actions.get(handle.index) ?? { host: "", op: "" }
        const action =
          update.args === undefined
            ? existing
            : { ...existing, args: toJson(update.args) }
        let replayError: Cause.Cause<ReplayStoreError> | undefined
        const wasSettled = settledSteps.has(handle.index)
        let observe = observations.get(handle.index) ?? {}
        let frames = new Map<string, Terminal.CapturedFrame>()
        if (!wasSettled) {
          const observed = yield* Effect.exit(observeAllUnlocked(false))
          if (Exit.isSuccess(observed)) {
            observe = observed.value.observe
            frames = observed.value.frames
          } else {
            replayError = observed.cause
          }
        }
        let nextMeta: Json | undefined = metas.get(handle.index)
        if (update.status !== undefined) {
          nextMeta = mergeMeta(nextMeta, { status: update.status })
          metas.set(handle.index, nextMeta)
        }
        const patch: StepPatch = {
          action,
          observe,
          tEndNs: nowNs(),
          ...(update.error === undefined
            ? {}
            : { failures: [toJson(update.error)] }),
          ...(update.status === undefined || nextMeta === undefined
            ? {}
            : { meta: nextMeta }),
        }
        yield* store.updateStep(handle.index, patch)
        actions.set(handle.index, action)
        observations.set(handle.index, observe)
        if (!wasSettled && frames.size > 0) pendingFrames.set(handle.index, frames)
        if (update.error !== undefined) {
          stepFailures.set(handle.index, update.error)
          lastFailed = handle.index
        }
        if (replayError !== undefined)
          return yield* Effect.failCause(replayError)
      }),
    )

  const settled = (description: string) =>
    Effect.suspend(() => {
      const cutoff = nextStartSeq
      return lock.withPermit(
        Effect.gen(function* () {
          let index: number | undefined
          let latestSeq = -Infinity
          for (const [candidate, seq] of startSeqByIndex) {
            if (seq < cutoff && seq > latestSeq) {
              latestSeq = seq
              index = candidate
            }
          }
          if (index === undefined) {
            yield* ensureBootUnlocked()
            const { observe } = yield* observeAllUnlocked(true)
            bootObserve = observe
            const base = isRecord(bootMeta) ? { ...bootMeta } : {}
            const waits = Array.isArray(base.waits) ? [...base.waits] : []
            waits.push(description)
            bootMeta = toJson({ ...base, waits })
            if (bootCaptured) yield* writeBootUnlocked
            return
          }
          const { observe, frames } = yield* observeAllUnlocked(true)
          const previous = metas.get(index)
          const base = isRecord(previous) ? { ...previous } : {}
          const waits = Array.isArray(base.waits) ? [...base.waits] : []
          waits.push(description)
          const nextMeta = toJson({ ...base, waits })
          metas.set(index, nextMeta)
          observations.set(index, observe)
          settledSteps.add(index)
          pendingFrames.set(index, frames)
          yield* store.updateStep(index, { observe, meta: nextMeta })
        }),
      )
    })

  const event = (entry: {
    readonly host: string
    readonly name: string
    readonly data?: unknown
  }) =>
    lock.withPermit(
      Effect.gen(function* () {
        const next: Event = {
          host: entry.host,
          name: entry.name,
          tNs: nowNs(),
          ...(entry.data === undefined ? {} : { data: toJson(entry.data) }),
        }
        if (activeForeground !== undefined) {
          activeForeground.events.push(next)
          return
        }
        const index = lastForegroundIndex
        if (index === undefined) {
          bootEvents = [...bootEvents, next]
          if (bootCaptured) yield* writeBootUnlocked
          return
        }
        const events = [...(eventsByStep.get(index) ?? []), next]
        eventsByStep.set(index, events)
        yield* store.updateStep(index, { events })
      }),
    )

  const findFailedStep = (input: FinalizeInput): number | undefined => {
    const fatal =
      input.cause === undefined ? input.failure : exitFailure(input.cause)
    if (fatal === undefined) return undefined
    let matched: number | undefined
    for (const [index, error] of stepFailures.entries()) {
      if (sameFailure(error, fatal)) matched = index
    }
    return matched
  }

  const finalize = (input: FinalizeInput = {}) =>
    lock.withPermit(
      Effect.gen(function* () {
        if (finalized !== undefined) return finalized
        yield* flushPendingUnlocked
        yield* ensureBootUnlocked(true)
        const status: "pass" | "fail" = input.status ?? "pass"
        const failedStep = input.failedStep ?? findFailedStep(input)
        const outcome: Outcome =
          status === "pass"
            ? { status: "pass" }
            : {
                status: "fail",
                ...(input.failure === undefined
                  ? {}
                  : { failure: toJson(input.failure) }),
                ...(failedStep === undefined ? {} : { failedStep }),
              }
        yield* store.setOutcome(outcome)
        const path = yield* store.finalize()
        finalized = path
        return path
      }),
    )

  return {
    store,
    register,
    unregister,
    step,
    reserve,
    complete,
    settled,
    event,
    captureBoot,
    finalize,
    lastFailedStep: () => lastFailed,
    stepCount: () => (lastIndex === undefined ? 0 : lastIndex + 1),
  } satisfies ReplayRecorder
})

export * as ReplayRecorder from "./recorder.js"
