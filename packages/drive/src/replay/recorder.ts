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
} from "./schema.js"
import type { ReplayStoreError, StepPatch, Store, VideoAttachment } from "./store.js"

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
  /** Finished MP4 files to bundle into the archive under `videos/`. */
  readonly videos?: ReadonlyArray<VideoAttachment>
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
  /**
   * Records that a host's video recording generation started at this instant
   * (the same monotonic clock as tStartNs) and returns that generation's
   * tStartNs so its finished video can be matched to its observations.
   */
  readonly markVideoStart: (hostId: string) => Effect.Effect<string, ReplayStoreError>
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
  if (typeof value === "string" || typeof value === "boolean") return value
  if (typeof value === "number") return Number.isFinite(value) ? value : String(value)
  if (typeof value === "bigint") return value.toString()
  if (typeof value === "function" || typeof value === "symbol") return undefined
  if (seen.has(value)) return "[circular]"
  seen.add(value)
  if (value instanceof Uint8Array) return Array.from(value)
  if (value instanceof Date) return value.toISOString()
  if (value instanceof Error) {
    const record: Record<string, unknown> = {}
    for (const [key, raw] of Object.entries(value)) {
      const entry = sanitizeJson(raw, seen)
      if (entry !== undefined) record[key] = entry
    }
    const tag = Object.getOwnPropertyDescriptor(value, "_tag")?.value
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
  const parsed: Json = JSON.parse(JSON.stringify(sanitized))
  return parsed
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
    const leftTag = "_tag" in left ? left._tag : undefined
    const rightTag = "_tag" in right ? right._tag : undefined
    if (typeof leftTag !== "string" || leftTag !== rightTag) return false
    const leftMessage = "message" in left ? left.message : undefined
    const rightMessage = "message" in right ? right.message : undefined
    return leftMessage === rightMessage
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
  type VideoGeneration = {
    readonly id: number
    readonly hostId: string
    readonly tStartNs: string
    tEndNs?: string
    anchorStartNs?: string
    durationMs?: number
  }
  const videoGenerations: VideoGeneration[] = []
  const activeGeneration = new Map<string, VideoGeneration>()
  let nextGenerationId = 0
  type ObservedMeta = {
    readonly tNs: string
    readonly generationId?: number
    readonly fallbackShot?: string
  }
  type MutableObservation = {
    -readonly [K in keyof ReplayObservation]: ReplayObservation[K]
  }
  const bootObservedMeta = new Map<string, ObservedMeta>()
  const stepObservedMeta = new Map<number, Map<string, ObservedMeta>>()
  const stagedShots = new Set<string>()
  const retainedFrames = new Map<number | "boot", Map<string, Terminal.CapturedFrame>>()
  const actions = new Map<number, Action>()
  const observations = new Map<number, Record<string, ReplayObservation>>()
  const metas = new Map<number, Json>()
  const eventsByStep = new Map<number, Event[]>()
  const pendingFrames = new Map<number, Map<string, Terminal.CapturedFrame>>()
  const stepFailures = new Map<number, unknown>()
  let bootObserve: Record<string, ReplayObservation> = {}
  let bootFrames = new Map<string, Terminal.CapturedFrame>()
  let bootEvents: Event[] = []
  let bootMeta: Json | undefined
  let bootCaptured = false
  let bootReady = options.deferBoot !== true
  let lastIndex: number | undefined
  let lastForegroundIndex: number | undefined
  let nextStartSeq = 0
  const startSeqByIndex = new Map<number, number>()
  let nextWaitSeq = 0
  let nextActivitySeq = 0
  const foregroundIndices = new Set<number>()
  const completedSteps = new Set<number>()
  const completedActivity = new Map<number, number>()
  const settledSteps = new Set<number>()
  const settledWaitSeq = new Map<number, number>()
  let activeForeground: { events: Event[] } | undefined
  let lastFailed: number | undefined
  let finalized: string | undefined

  const observedMetaFor = (slot: number | "boot") => {
    if (slot === "boot") return bootObservedMeta
    let map = stepObservedMeta.get(slot)
    if (map === undefined) {
      map = new Map()
      stepObservedMeta.set(slot, map)
    }
    return map
  }

  const retainedFramesFor = (slot: number | "boot") => {
    let map = retainedFrames.get(slot)
    if (map === undefined) {
      map = new Map()
      retainedFrames.set(slot, map)
    }
    return map
  }

  const videoAtMsFor = (
    generation: VideoGeneration | undefined,
    tNs: string,
  ): number | undefined => {
    if (generation === undefined) return undefined
    const anchor = generation.anchorStartNs ?? generation.tStartNs
    const elapsedMs = (Number(tNs) - Number(anchor)) / 1_000_000
    return Math.max(0, Math.round(elapsedMs * 1000) / 1000)
  }

  const observeAllUnlocked = (settled: boolean, slot: number | "boot") =>
    Effect.gen(function* () {
      const observe: Record<string, ReplayObservation> = {}
      const frames = new Map<string, Terminal.CapturedFrame>()
      const observedAtNs = nowNs()
      for (const entry of registered.values()) {
        if (entry.observe === undefined) continue
        const observed = yield* entry.observe.pipe(
          Effect.catchCause(() => Effect.succeed(undefined)),
        )
        if (observed === undefined) continue
        const generation = activeGeneration.get(entry.id)
        const videoAtMs = videoAtMsFor(generation, observedAtNs)
        const metaMap = observedMetaFor(slot)
        if (observed.kind === "terminal") {
          const frame = observed.frame
          const relative = yield* store.writeFrame(frame)
          if (generation === undefined) {
            frames.set(entry.id, frame)
            retainedFrames.get(slot)?.delete(entry.id)
          } else {
            retainedFramesFor(slot).set(entry.id, frame)
          }
          observe[entry.id] = {
            frame: relative,
            screenHash: screenHash(frame),
            ...(videoAtMs === undefined ? {} : { videoAtMs }),
            settled,
          }
          metaMap.set(entry.id, {
            tNs: observedAtNs,
            ...(generation === undefined
              ? {}
              : { generationId: generation.id }),
          })
        } else {
          // Stage every image so a video-backed host still has a screenshot
          // fallback if its video fails; staged shots are omitted from the zip
          // when the host's video is present.
          const shot = yield* store.writeShot(observed.png, "png")
          if (generation !== undefined) {
            stagedShots.add(shot)
            observe[entry.id] = {
              screenHash: imageHash(observed.png),
              ...(observed.snapshot === undefined
                ? {}
                : { snapshot: toJson(observed.snapshot) }),
              ...(videoAtMs === undefined ? {} : { videoAtMs }),
              settled,
            }
            metaMap.set(entry.id, {
              tNs: observedAtNs,
              generationId: generation.id,
              fallbackShot: shot,
            })
          } else {
            observe[entry.id] = {
              screenshot: shot,
              screenHash: imageHash(observed.png),
              ...(observed.snapshot === undefined
                ? {}
                : { snapshot: toJson(observed.snapshot) }),
              settled,
            }
            metaMap.set(entry.id, { tNs: observedAtNs })
          }
        }
      }
      return { observe, frames }
    })

  const mergeObservations = (
    previous: Record<string, ReplayObservation> | undefined,
    next: Record<string, ReplayObservation>,
  ): Record<string, ReplayObservation> => {
    const merged = { ...previous }
    for (const [hostId, observation] of Object.entries(next)) {
      merged[hostId] = observation
    }
    return merged
  }

  const mergeFrames = (
    previous: Map<string, Terminal.CapturedFrame> | undefined,
    next: Map<string, Terminal.CapturedFrame>,
  ) => {
    const merged = new Map(previous)
    for (const [hostId, frame] of next) merged.set(hostId, frame)
    return merged
  }

  const hasObservableHosts = () =>
    [...registered.values()].some((entry) => entry.observe !== undefined)

  const markCompleted = (index: number) => {
    completedSteps.add(index)
    completedActivity.set(index, nextActivitySeq++)
  }

  const flushPendingUnlocked = Effect.gen(function* () {
    for (const [index, frames] of pendingFrames) {
      if (frames.size === 0) {
        pendingFrames.delete(index)
        continue
      }
      const current = { ...observations.get(index) }
      for (const [hostId, frame] of frames) {
        if (stepObservedMeta.get(index)?.get(hostId)?.generationId !== undefined)
          continue
        const shot = yield* store.renderShot(frame)
        current[hostId] = Object.assign({}, current[hostId], { screenshot: shot })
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

  const renderBootShotsUnlocked = Effect.gen(function* () {
    if (bootFrames.size === 0) return
    let changed = false
    for (const [hostId, frame] of bootFrames) {
      const current = bootObserve[hostId]
      if (current === undefined) continue
      if (bootObservedMeta.get(hostId)?.generationId !== undefined) continue
      const shot = yield* store.renderShot(frame)
      bootObserve = {
        ...bootObserve,
        [hostId]: Object.assign({}, current, { screenshot: shot }),
      }
      changed = true
    }
    if (changed) yield* writeBootUnlocked
  })

  const ensureBootUnlocked = (force = false) =>
    Effect.gen(function* () {
      if (bootCaptured) return
      if (!bootReady && !force) return
      const { observe, frames } = yield* observeAllUnlocked(true, "boot")
      bootObserve = observe
      bootFrames = mergeFrames(bootFrames, frames)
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

  const markVideoStart = (hostId: string) =>
    lock.withPermit(
      Effect.sync(() => {
        const previous = activeGeneration.get(hostId)
        if (previous !== undefined) {
          previous.tEndNs ??= nowNs()
          activeGeneration.delete(hostId)
        }
        const generation: VideoGeneration = {
          id: nextGenerationId++,
          hostId,
          tStartNs: nowNs(),
        }
        videoGenerations.push(generation)
        activeGeneration.set(hostId, generation)
        return generation.tStartNs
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
        const active = activeGeneration.get(hostId)
        if (active !== undefined) {
          active.tEndNs = nowNs()
          activeGeneration.delete(hostId)
        }
        registered.delete(hostId)
      }),
    )

  const step = <A, E>(
    action: RecordedAction,
    apply: Effect.Effect<A, E>,
  ): Effect.Effect<A, E | ReplayStoreError> =>
    Effect.suspend(() => {
      // Allocate the start sequence synchronously, before any lock waits, so
      // ordering is causal even when another step is flushing pending frames.
      const startSeq = nextStartSeq++
      const tStartNs = nowNs()
      const recordedAction = cleanAction(action)
      return Effect.gen(function* () {
        // Reserve the foreground slot in the store before apply runs, like
        // reserve() does for background steps, so replay.steps stays in start
        // order even when apply triggers background steps and even if the run
        // aborts mid-apply.
        const slotExit = yield* Effect.exit(
          lock.withPermit(
            Effect.gen(function* () {
              yield* flushPendingUnlocked
              yield* ensureBootUnlocked()
              const index = yield* store.appendStep({
                action: recordedAction,
                observe: {},
                tStartNs,
              })
              actions.set(index, recordedAction)
              observations.set(index, {})
              startSeqByIndex.set(index, startSeq)
              foregroundIndices.add(index)
              lastIndex = index
              lastForegroundIndex = index
              return index
            }),
          ),
        )
        if (Exit.isFailure(slotExit))
          return yield* Effect.failCause(slotExit.cause)
        const index = slotExit.value
        const active = { events: [] as Event[] }
        activeForeground = active
        return yield* Effect.gen(function* () {
          const exit = yield* Effect.exit(apply)
          markCompleted(index)
          const tEndNs = nowNs()
          const recordExit = yield* Effect.exit(
            lock.withPermit(
              Effect.gen(function* () {
                let replayError: Cause.Cause<ReplayStoreError> | undefined
                const flushExit = yield* Effect.exit(flushPendingUnlocked)
                if (Exit.isFailure(flushExit)) replayError = flushExit.cause
                let observe = observations.get(index) ?? {}
                let frames = pendingFrames.get(index)
                if (replayError === undefined) {
                  const observed = yield* Effect.exit(
                    observeAllUnlocked(settledSteps.has(index), index),
                  )
                  if (Exit.isSuccess(observed)) {
                    observe = mergeObservations(observe, observed.value.observe)
                    frames = mergeFrames(frames, observed.value.frames)
                  } else {
                    replayError = observed.cause
                  }
                }
                const events = active.events
                const patch: StepPatch = {
                  observe,
                  tEndNs,
                  ...(events.length === 0
                    ? {}
                    : { events: [...events] }),
                  ...(Exit.isFailure(exit)
                    ? { failures: [toJson(exitFailure(exit.cause))] }
                    : {}),
                }
                yield* store.updateStep(index, patch)
                observations.set(index, observe)
                if (events.length > 0) eventsByStep.set(index, [...events])
                if (frames !== undefined && frames.size > 0)
                  pendingFrames.set(index, frames)
                if (Exit.isFailure(exit)) {
                  stepFailures.set(index, exitFailure(exit.cause))
                  lastFailed = index
                }
                if (replayError !== undefined) {
                  return yield* Effect.failCause(replayError)
                }
                return undefined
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
      })
    })

  const reserve = (action: RecordedAction) =>
    Effect.suspend(() => {
      // Synchronous start sequence before any lock waits (see step()).
      const startSeq = nextStartSeq++
      const recordedAction = cleanAction(action)
      return lock.withPermit(
        Effect.gen(function* () {
          yield* flushPendingUnlocked
          yield* ensureBootUnlocked()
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
    })

  const complete = (
    handle: StepHandle,
    update: {
      readonly args?: unknown
      readonly status?: string
      readonly error?: unknown
      readonly meta?: Record<string, unknown>
    },
  ) => {
    // Rule for a step that a wait settled while it was still in flight:
    // complete() re-observes and re-settles it (settled: true) so the step
    // keeps its final observation. If a wait that began after this complete()
    // call already settled the step before complete() got the lock, that
    // wait's observation wins and complete() only fills in metadata.
    const completedAfterWait = nextWaitSeq
    markCompleted(handle.index)
    return lock.withPermit(
      Effect.gen(function* () {
        const existing = actions.get(handle.index) ?? { host: "", op: "" }
        const action: Action =
          update.args === undefined
            ? existing
            : { host: existing.host, op: existing.op, args: toJson(update.args) }
        let replayError: Cause.Cause<ReplayStoreError> | undefined
        const wasSettled = settledSteps.has(handle.index)
        const settledByWait = settledWaitSeq.get(handle.index)
        const keepSettledObservation =
          wasSettled &&
          settledByWait !== undefined &&
          settledByWait >= completedAfterWait
        let observe = observations.get(handle.index) ?? {}
        let frames =
          pendingFrames.get(handle.index) ??
          new Map<string, Terminal.CapturedFrame>()
        if (!keepSettledObservation) {
          // Re-settling an in-flight-settled step keeps settled: true.
          const observed = yield* Effect.exit(observeAllUnlocked(wasSettled, handle.index))
          if (Exit.isSuccess(observed)) {
            observe = mergeObservations(observe, observed.value.observe)
            frames = mergeFrames(frames, observed.value.frames)
          } else {
            replayError = observed.cause
          }
        }
        let nextMeta: Json | undefined = metas.get(handle.index)
        if (update.meta !== undefined) {
          nextMeta = mergeMeta(nextMeta, update.meta)
          metas.set(handle.index, nextMeta)
        }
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
          ...(nextMeta === undefined ? {} : { meta: nextMeta }),
        }
        yield* store.updateStep(handle.index, patch)
        actions.set(handle.index, action)
        observations.set(handle.index, observe)
        if (!keepSettledObservation && frames.size > 0)
          pendingFrames.set(handle.index, frames)
        if (update.error !== undefined) {
          stepFailures.set(handle.index, update.error)
          lastFailed = handle.index
        }
        if (replayError !== undefined)
          return yield* Effect.failCause(replayError)
        return undefined
      }),
    )
  }

  const settled = (description: string) => {
    // Capture the wait-start cutoff and wait order synchronously when the wait
    // begins, before acquiring the lock. Foreground steps that start at or
    // after this point are never eligible to be settled by this wait.
    const cutoff = nextStartSeq
    const waitSeq = nextWaitSeq++
    return lock.withPermit(
      Effect.gen(function* () {
        let lastForeground: number | undefined
        let lastForegroundSeq = -Infinity
        for (const candidate of foregroundIndices) {
          const seq = startSeqByIndex.get(candidate)
          if (seq === undefined || seq >= cutoff) continue
          if (seq > lastForegroundSeq) {
            lastForegroundSeq = seq
            lastForeground = candidate
          }
        }
        // Eligible scope: background steps started since the latest eligible
        // foreground step (older steps are superseded by it), or the
        // foreground step itself when nothing newer started. With no eligible
        // foreground step, only background steps remain. Background steps stay
        // eligible even when they start during the wait they serve (for
        // example an llm.respond triggered by submit), because their start is
        // still causally part of the wait's answer.
        const scope: number[] = []
        if (lastForeground !== undefined) {
          for (const [candidate, seq] of startSeqByIndex) {
            if (!foregroundIndices.has(candidate) && seq > lastForegroundSeq)
              scope.push(candidate)
          }
          if (scope.length === 0) scope.push(lastForeground)
        } else {
          for (const candidate of startSeqByIndex.keys()) {
            if (!foregroundIndices.has(candidate)) scope.push(candidate)
          }
        }
        let index: number | undefined
        // Prefer unsettled completed steps, newest completion first.
        let bestActivity = -Infinity
        for (const candidate of scope) {
          if (settledSteps.has(candidate) || !completedSteps.has(candidate))
            continue
          const activity = completedActivity.get(candidate) ?? -Infinity
          if (activity > bestActivity) {
            bestActivity = activity
            index = candidate
          }
        }
        if (index === undefined) {
          // Then unsettled in-flight steps, latest started first (streaming).
          let bestSeq = -Infinity
          for (const candidate of scope) {
            if (settledSteps.has(candidate)) continue
            const seq = startSeqByIndex.get(candidate) ?? -Infinity
            if (seq > bestSeq) {
              bestSeq = seq
              index = candidate
            }
          }
        }
        if (index === undefined && scope.length > 0) {
          // Re-settle the latest step in scope only when no unsettled step
          // remains (repeated waits with no new step since).
          let bestSeq = -Infinity
          for (const candidate of scope) {
            const seq = startSeqByIndex.get(candidate) ?? -Infinity
            if (seq > bestSeq) {
              bestSeq = seq
              index = candidate
            }
          }
        }
        if (index === undefined) {
          if (!bootCaptured && bootReady) {
            const { observe, frames } = yield* observeAllUnlocked(true, "boot")
            bootObserve = observe
            bootFrames = mergeFrames(bootFrames, frames)
            bootCaptured = true
          } else if (bootCaptured) {
            const { observe, frames } = yield* observeAllUnlocked(true, "boot")
            bootObserve = mergeObservations(bootObserve, observe)
            bootFrames = mergeFrames(bootFrames, frames)
          }
          const base = isRecord(bootMeta) ? Object.assign({}, bootMeta) : {}
          const waits = Array.isArray(base.waits) ? [...base.waits] : []
          waits.push(description)
          bootMeta = toJson(Object.assign({}, base, { waits }))
          if (bootCaptured) yield* writeBootUnlocked
          return
        }
        const previousObserve = observations.get(index) ?? {}
        const previousFrames = pendingFrames.get(index)
        const { observe: fresh, frames: freshFrames } =
          yield* observeAllUnlocked(true, index)
        const observe = mergeObservations(previousObserve, fresh)
        const frames = mergeFrames(previousFrames, freshFrames)
        const previous = metas.get(index)
        const base = isRecord(previous) ? Object.assign({}, previous) : {}
        const waits = Array.isArray(base.waits) ? [...base.waits] : []
        waits.push(description)
        const nextMeta = toJson(Object.assign({}, base, { waits }))
        metas.set(index, nextMeta)
        observations.set(index, observe)
        const capturedAny = Object.keys(fresh).length > 0
        if (capturedAny || !hasObservableHosts()) {
          settledSteps.add(index)
          settledWaitSeq.set(index, waitSeq)
        }
        if (frames.size > 0) pendingFrames.set(index, frames)
        yield* store.updateStep(index, { observe, meta: nextMeta })
      }),
    )
  }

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
        yield* renderBootShotsUnlocked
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
        const inputVideos = input.videos ?? []
        const usedGenerations = new Set<number>()
        const findGeneration = (video: VideoAttachment): VideoGeneration | undefined => {
          if (video.host === undefined) return undefined
          if (video.tStartNs !== undefined) {
            return videoGenerations.find(
              (generation) =>
                generation.hostId === video.host &&
                generation.tStartNs === video.tStartNs &&
                !usedGenerations.has(generation.id),
            )
          }
          const candidates = videoGenerations.filter(
            (generation) =>
              generation.hostId === video.host &&
              !usedGenerations.has(generation.id),
          )
          return candidates.at(-1)
        }
        const videos = inputVideos.map((video) => {
          const generation = findGeneration(video)
          if (generation === undefined) return video
          usedGenerations.add(generation.id)
          if (video.durationMs !== undefined && Number.isFinite(video.durationMs)) {
            // A finished video's duration anchors its own t = 0 at
            // finishNs - durationMs, correcting cold-boot skew.
            const finishNs = generation.tEndNs ?? nowNs()
            const anchored = Math.max(
              0,
              Number(finishNs) - Math.round(video.durationMs * 1_000_000),
            )
            generation.anchorStartNs = String(anchored)
            generation.durationMs = video.durationMs
            return { ...video, tStartNs: generation.anchorStartNs }
          }
          generation.anchorStartNs = generation.tStartNs
          return { ...video, tStartNs: video.tStartNs ?? generation.tStartNs }
        })
        const referencedShots = new Set<string>()
        const adjustSlot = (
          slot: number | "boot",
          current: Record<string, ReplayObservation>,
        ) =>
          Effect.gen(function* () {
            const metaMap =
              slot === "boot" ? bootObservedMeta : stepObservedMeta.get(slot)
            let changed = false
            const next: Record<string, ReplayObservation> = { ...current }
            for (const [hostId, observation] of Object.entries(current)) {
              const meta = metaMap?.get(hostId)
              if (meta?.generationId === undefined) {
                if (observation.screenshot !== undefined)
                  referencedShots.add(observation.screenshot)
                continue
              }
              const generation = videoGenerations.find(
                (candidate) => candidate.id === meta.generationId,
              )
              const updated: MutableObservation = Object.assign({}, observation)
              delete updated.videoAtMs
              delete updated.screenshot
              if (
                generation !== undefined &&
                usedGenerations.has(generation.id)
              ) {
                const videoAtMs = videoAtMsFor(generation, meta.tNs)
                if (videoAtMs !== undefined) updated.videoAtMs = videoAtMs
                next[hostId] = updated
                changed = true
                continue
              }
              // This recording generation produced no video: strip dangling
              // videoAtMs and attach a retained screenshot fallback.
              let screenshot = meta.fallbackShot
              if (screenshot === undefined) {
                const frame = retainedFrames.get(slot)?.get(hostId)
                if (frame !== undefined)
                  screenshot = yield* store.renderShot(frame)
              }
              if (screenshot !== undefined) {
                updated.screenshot = screenshot
                referencedShots.add(screenshot)
              }
              next[hostId] = updated
              changed = true
            }
            return { next, changed }
          })
        const bootAdjusted = yield* adjustSlot("boot", bootObserve)
        if (bootAdjusted.changed) {
          bootObserve = bootAdjusted.next
          yield* writeBootUnlocked
        }
        for (const [index, observation] of observations) {
          const adjusted = yield* adjustSlot(index, observation)
          if (!adjusted.changed) continue
          observations.set(index, adjusted.next)
          yield* store.updateStep(index, { observe: adjusted.next })
        }
        const omittedShots = [...stagedShots].filter(
          (shot) => !referencedShots.has(shot),
        )
        const path = yield* store.finalize({
          ...(videos.length === 0 ? {} : { videos }),
          ...(omittedShots.length === 0 ? {} : { omit: omittedShots }),
        })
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
    markVideoStart,
    finalize,
    lastFailedStep: () => lastFailed,
    stepCount: () => (lastIndex === undefined ? 0 : lastIndex + 1),
  } satisfies ReplayRecorder
})

export * as ReplayRecorder from "./recorder.js"
