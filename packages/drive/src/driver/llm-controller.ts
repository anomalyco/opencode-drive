import * as Cause from "effect/Cause"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as FiberSet from "effect/FiberSet"
import * as Queue from "effect/Queue"
import * as Ref from "effect/Ref"
import * as Schema from "effect/Schema"
import * as Scope from "effect/Scope"
import * as Semaphore from "effect/Semaphore"
import * as Stream from "effect/Stream"
import * as Llm from "../llm/index.js"
import { isTitleRequest } from "../llm/internal.js"
import type { BackendConnection } from "../simulation/connector.js"
import {
  causeError,
  controllerError,
  LlmCallError,
  LlmControllerError,
  LlmSettlementError,
} from "./llm-errors.js"
import * as LlmResponder from "./llm-responder.js"
import * as LlmState from "./llm-state.js"

/**
 * The concurrency shell of the LLM controller. Decision logic lives in the
 * pure `llm-state.ts` module; wire streaming lives in `llm-responder.ts`.
 * This module owns the lock, the state ref, job fibers, and deferreds.
 */

export {
  LlmCallError,
  LlmControllerError,
  LlmModeError,
  LlmSettlementError,
} from "./llm-errors.js"
export type {
  RespondResult,
  RespondStatus,
  Response,
} from "./llm-responder.js"
export type { ServeHandler, TitleHandler } from "./llm-state.js"

export interface Options {
  /** Per-backend-RPC timeout in milliseconds. Defaults to 30,000. */
  readonly requestTimeout?: number
  /** Time allowed for queued and active responses to settle. Defaults to 30,000. */
  readonly settlementTimeout?: number
}

/** A pending normal call. */
export interface CallInfo {
  readonly call: string
  readonly requestId: string
  readonly request: unknown
}

/** The identity passed to answer listeners. */
export interface CallRef {
  readonly call: string
  readonly requestId: string
}

/** The result passed to answer listeners. */
export interface AnswerResult {
  readonly outputs: ReadonlyArray<Llm.Output>
  readonly status: LlmResponder.RespondStatus
}

/** Receives started/finished events for every normal LLM answer. */
export interface Listener {
  readonly started: (call: CallRef) => Effect.Effect<void>
  readonly finished: (
    call: CallRef,
    result: AnswerResult,
  ) => Effect.Effect<void>
}

export interface Controller {
  /** Attaches one backend generation while preserving response state. */
  readonly attach: (
    backend: BackendConnection,
  ) => Effect.Effect<Attachment, LlmControllerError>
  readonly queue: (
    ...output: ReadonlyArray<Llm.Output>
  ) => Effect.Effect<void, LlmState.RejectionError>
  readonly send: (
    ...output: ReadonlyArray<Llm.Output>
  ) => Effect.Effect<void, LlmState.RejectionError>
  readonly serve: (
    handler: LlmState.ServeHandler,
  ) => Effect.Effect<void, LlmState.RejectionError>
  readonly title: (
    handler: LlmState.TitleHandler,
  ) => Effect.Effect<void, LlmState.RejectionError>
  /** Pending normal calls, in arrival order. */
  readonly calls: () => Effect.Effect<ReadonlyArray<CallInfo>>
  /** Waits for the next pending call or a specific named pending call. */
  readonly take: (
    call?: string,
  ) => Effect.Effect<CallInfo, LlmState.RejectionError>
  /** Answers a pending call by id. */
  readonly respond: (
    call: string,
    output: Iterable<Llm.Output> | Stream.Stream<Llm.Output>,
  ) => Effect.Effect<void, LlmState.RejectionError>
  /** Registers a listener for every normal answer. */
  readonly listen: (listener: Listener) => Effect.Effect<void>
  readonly settle: () => Effect.Effect<
    void,
    LlmControllerError | LlmSettlementError
  >
  /** Interrupts request routing and response workers. Used by the driver coordinator. */
  readonly shutdown: () => Effect.Effect<void>
  /** Fails when request routing or the backend connection fails. */
  readonly failure: Effect.Effect<never, LlmControllerError>
}

export interface Attachment {
  readonly detach: () => Effect.Effect<void>
}

/** A committed normal job: its selection plus the shell-owned completion. */
interface NormalJob extends LlmState.NormalStart {
  readonly completion: LlmState.Completion
  readonly listeners: ReadonlyArray<Listener>
}

type ListenerEvent =
  | {
      readonly _tag: "Started"
      readonly call: CallRef
      readonly listeners: ReadonlyArray<Listener>
    }
  | {
      readonly _tag: "Finished"
      readonly call: CallRef
      readonly result: AnswerResult
      readonly listeners: ReadonlyArray<Listener>
    }
  | { readonly _tag: "Barrier"; readonly done: Deferred.Deferred<void> }

const NonNegativeMilliseconds = Schema.Finite.check(
  Schema.isGreaterThanOrEqualTo(0),
)
const decodeOutputs = Schema.decodeUnknownEffect(Schema.Array(Llm.Output))

const toResponse = (
  output: Iterable<Llm.Output> | Stream.Stream<Llm.Output>,
): Effect.Effect<LlmResponder.Response, LlmControllerError> =>
  Stream.isStream(output)
    ? Effect.succeed(output)
    : Effect.try({
        try: () => Array.from(output),
        catch: (cause) => controllerError("respond", cause),
      }).pipe(
        Effect.flatMap((items) =>
          decodeOutputs(items).pipe(
            Effect.map((decoded) => Stream.fromIterable(decoded)),
            Effect.mapError((cause) => controllerError("respond", cause)),
          ),
        ),
      )

const callRef = (request: LlmState.CallRequest): CallRef => ({
  call: request.call,
  requestId: request.request.id,
})

export const make = Effect.fn("LlmController.make")(function* (
  backendOrOptions?: BackendConnection | Options,
  explicitOptions?: Options,
) {
  const initialBackend = isBackendConnection(backendOrOptions)
    ? backendOrOptions
    : undefined
  const options = isBackendConnection(backendOrOptions)
    ? explicitOptions
    : backendOrOptions
  const requestTimeout = NonNegativeMilliseconds.make(
    options?.requestTimeout ?? 30_000,
  )
  const settlementTimeout = NonNegativeMilliseconds.make(
    options?.settlementTimeout ?? 30_000,
  )
  const responder = LlmResponder.make({ requestTimeout })

  const state = yield* Ref.make(LlmState.initial)
  const lock = yield* Semaphore.make(1)
  const changeSignal = yield* Ref.make(yield* Deferred.make<void>())
  const listenerEvents = yield* Queue.unbounded<ListenerEvent>()
  const listenerDispatcher = yield* Ref.make<number | undefined>(undefined)
  const listenersRef = yield* Ref.make<ReadonlyArray<Listener>>([])
  const failureSignal = yield* Deferred.make<never, LlmControllerError>()
  const tasks = yield* FiberSet.make<void, never>()
  const parentScope = yield* Scope.Scope
  const attached = yield* Ref.make<
    { readonly backend: BackendConnection; readonly scope: Scope.Closeable }
    | undefined
  >(undefined)

  yield* Effect.addFinalizer(() => Queue.shutdown(listenerEvents))

  /** Wakes every waiter; callers must hold the lock. */
  const notify = Effect.gen(function* () {
    const previous = yield* Ref.get(changeSignal)
    const next = yield* Deferred.make<void>()
    yield* Ref.set(changeSignal, next)
    yield* Deferred.succeed(previous, undefined)
  }).pipe(Effect.asVoid)

  const emitListenerEvent = (event: ListenerEvent) =>
    Queue.offer(listenerEvents, event).pipe(Effect.asVoid)

  const emitStarted = (job: NormalJob) =>
    job.listeners.length === 0
      ? Effect.void
      : emitListenerEvent({
          _tag: "Started",
          call: callRef(job.request),
          listeners: job.listeners,
        })

  const emitFinished = (job: NormalJob, result: AnswerResult) =>
    job.listeners.length === 0
      ? Effect.void
      : emitListenerEvent({
          _tag: "Finished",
          call: callRef(job.request),
          result,
          listeners: job.listeners,
        })

  const flushListeners = Effect.gen(function* () {
    // A listener calling send/respond runs on the dispatcher fiber itself;
    // waiting for a barrier queued behind its own event would deadlock.
    if ((yield* Ref.get(listenerDispatcher)) === (yield* Effect.fiberId))
      return
    const done = yield* Deferred.make<void>()
    const offered = yield* Queue.offer(listenerEvents, {
      _tag: "Barrier",
      done,
    })
    if (!offered) return
    yield* Deferred.await(done)
  })

  const respondTo = (
    request: LlmState.AttachedRequest,
    output: LlmResponder.Response,
  ) => responder.respond(request.backend, request.request.id, output)

  const failCompletions = (
    completions: ReadonlyArray<LlmState.Completion>,
    error: LlmControllerError,
  ) =>
    Effect.forEach(
      completions,
      (completion) => Deferred.fail(completion, error),
      { discard: true },
    )

  /** Must run while holding the lock. */
  const recordFailureLocked = Effect.fn("LlmController.recordFailureLocked")(
    function* (error: LlmControllerError) {
      const current = yield* Ref.get(state)
      const [next, { failure, isFirst }] = LlmState.recordFailure(
        current,
        error,
      )
      yield* Ref.set(state, next)
      if (isFirst) yield* Deferred.fail(failureSignal, failure)
      yield* failCompletions(current.sendCompletions, failure)
      yield* notify
      return failure
    },
  )

  const dispatchListenerEvent = (event: ListenerEvent): Effect.Effect<void> => {
    if (event._tag === "Barrier")
      return Deferred.succeed(event.done, undefined).pipe(Effect.asVoid)
    if (event.listeners.length === 0) return Effect.void
    return Effect.forEach(
      event.listeners,
      (listener) =>
        Effect.suspend(() =>
          event._tag === "Started"
            ? listener.started(event.call)
            : listener.finished(event.call, event.result),
        ).pipe(
          Effect.catchCause((cause) =>
            lock
              .withPermit(recordFailureLocked(causeError("listen", cause)))
              .pipe(Effect.asVoid),
          ),
        ),
      { discard: true },
    )
  }

  // The listener dispatcher has its own lifetime: settlement failures clear
  // job tasks, but must not kill the queue that reports listener failures.
  yield* Effect.gen(function* () {
    yield* Ref.set(listenerDispatcher, yield* Effect.fiberId)
    yield* Effect.forever(
      Effect.flatMap(Queue.take(listenerEvents), dispatchListenerEvent),
    )
  }).pipe(Effect.forkIn(parentScope))

  const completeNormal = Effect.fn("LlmController.completeNormal")(function* (
    job: NormalJob,
    outcome: {
      readonly result?: AnswerResult
      readonly error?: LlmControllerError
    },
  ) {
    const sendCompletion = LlmState.NormalSource.$is("Queued")(job.source)
      ? job.source.response.completed
      : undefined
    yield* lock.withPermit(
      Effect.gen(function* () {
        yield* Ref.update(state, (current) =>
          LlmState.finishNormal(current, job.completion, sendCompletion),
        )
        if (outcome.error === undefined) {
          if (outcome.result !== undefined)
            yield* emitFinished(job, outcome.result)
          yield* Deferred.succeed(job.completion, undefined)
          if (sendCompletion !== undefined)
            yield* Deferred.succeed(sendCompletion, undefined)
        } else {
          yield* Deferred.fail(job.completion, outcome.error)
          if (sendCompletion !== undefined)
            yield* Deferred.fail(sendCompletion, outcome.error)
          yield* recordFailureLocked(outcome.error)
        }
        yield* notify
      }),
    )
  })

  // A response interrupted from below lost its backend mid-flight: the script
  // killed or detached the server while the reply was streaming. The job is
  // abandoned, not failed; recording it would poison the run with a phantom
  // controller failure. The respond fiber itself survives to observe this, so
  // a genuine responder error (any fail or defect reason) still records.
  const abandoned = (cause: Cause.Cause<unknown>) =>
    cause.reasons.length > 0 && cause.reasons.every(Cause.isInterruptReason)

  const runNormal = (job: NormalJob): Effect.Effect<void> => {
    const output = LlmState.NormalSource.$match(job.source, {
      Queued: ({ response }) =>
        respondTo(job.request, Stream.fromIterable(response.output)),
      Served: ({ handler }) =>
        Effect.suspend(() =>
          respondTo(job.request, handler(job.request.request, job.index)),
        ),
      Responded: ({ output }) => respondTo(job.request, output),
    })
    return Effect.matchCauseEffect(output, {
      onFailure: (cause) =>
        abandoned(cause)
          ? completeNormal(job, {
              result: { outputs: [], status: "abandoned" },
            })
          : completeNormal(job, {
              error: causeError("respond", cause, job.request.request.id),
            }),
      onSuccess: (result) => completeNormal(job, { result }),
    })
  }

  /** Starts every runnable normal job. Must run while holding the lock. */
  const drainLocked = Effect.fn("LlmController.drainLocked")(function* () {
    while (true) {
      const current = yield* Ref.get(state)
      const start = LlmState.nextNormal(current)
      if (start === undefined) return
      const completion = yield* Deferred.make<void, LlmControllerError>()
      const listeners = yield* Ref.get(listenersRef)
      const job: NormalJob = { ...start, completion, listeners }
      yield* Ref.set(state, LlmState.startNormal(current, start, completion))
      yield* emitStarted(job)
      yield* FiberSet.run(tasks, runNormal(job))
      yield* notify
    }
  })

  const completeTitle = Effect.fn("LlmController.completeTitle")(function* (
    completion: LlmState.Completion,
    error?: LlmControllerError,
  ) {
    yield* lock.withPermit(
      Effect.gen(function* () {
        yield* Ref.update(state, (current) =>
          LlmState.finishTitle(current, completion),
        )
        if (error === undefined) yield* Deferred.succeed(completion, undefined)
        else {
          yield* Deferred.fail(completion, error)
          yield* recordFailureLocked(error)
        }
        yield* notify
      }),
    )
  })

  /** Titles respond after in-flight normal jobs, outside request sequencing. */
  const startTitleLocked = Effect.fn("LlmController.startTitleLocked")(
    function* (request: LlmState.AttachedRequest) {
      const completion = yield* Deferred.make<void, LlmControllerError>()
      const current = yield* Ref.get(state)
      const [next, title] = LlmState.startTitle(current, completion)
      yield* Ref.set(state, next)
      const respond = Effect.gen(function* () {
        yield* Effect.forEach(title.awaiting, Deferred.await, { discard: true })
        const text = yield* Effect.suspend(() =>
          title.handler(request.request, title.index),
        )
        yield* respondTo(request, Stream.make(Llm.text(text)))
      })
      yield* FiberSet.run(
        tasks,
        Effect.matchCauseEffect(respond, {
          onFailure: (cause) =>
            abandoned(cause)
              ? completeTitle(completion)
              : completeTitle(
                  completion,
                  causeError("title", cause, request.request.id),
                ),
          onSuccess: () => completeTitle(completion),
        }),
      )
      yield* notify
    },
  )

  const routeRequest = (request: LlmState.AttachedRequest) =>
    lock.withPermit(
      Effect.gen(function* () {
        const current = yield* Ref.get(state)
        if (current.failure !== undefined || current.settled) return
        if (isTitleRequest(request.request.body)) {
          yield* startTitleLocked(request)
          return
        }
        yield* Ref.set(state, LlmState.pushRequest(current, request))
        yield* drainLocked()
        yield* notify
      }),
    )

  const recordRouterFailure = (cause: Cause.Cause<Schema.SchemaError>) =>
    lock.withPermit(
      Effect.gen(function* () {
        const current = yield* Ref.get(state)
        if (current.failure !== undefined || current.settled) return
        yield* recordFailureLocked(causeError("route requests", cause))
      }),
    )

  const attach = Effect.fn("LlmController.attach")(function* (
    backend: BackendConnection,
  ) {
    const scope = yield* lock.withPermit(
      Effect.gen(function* () {
        if ((yield* Ref.get(attached)) !== undefined)
          return yield* Effect.fail(
            controllerError("attach", "LLM backend is already attached"),
          )
        const scope = yield* Scope.fork(parentScope)
        yield* Ref.set(attached, { backend, scope })
        return scope
      }),
    )
    yield* backend.requests.pipe(
      Stream.runForEach((request) => routeRequest({ request, backend })),
      Effect.matchCauseEffect({
        onFailure: recordRouterFailure,
        onSuccess: () => Effect.void,
      }),
      Effect.forkIn(scope),
    )
    yield* backend.closed.pipe(
      Effect.andThen(
        lock.withPermit(
          Effect.gen(function* () {
            const active = yield* Ref.get(attached)
            if (active?.backend !== backend) return
            const current = yield* Ref.get(state)
            if (current.settled) return
            yield* recordFailureLocked(
              controllerError("backend", "backend connection closed"),
            )
          }),
        ),
      ),
      Effect.forkIn(scope),
    )
    const detach = Effect.fn("LlmController.detach")(function* () {
      const shouldClose = yield* lock.withPermit(
        Effect.gen(function* () {
          const active = yield* Ref.get(attached)
          if (active?.backend !== backend) return false
          yield* Ref.set(attached, undefined)
          return true
        }),
      )
      if (shouldClose) yield* Scope.close(scope, Exit.void)
    })
    return { detach } satisfies Attachment
  })

  const enqueue = Effect.fn("LlmController.enqueue")(function* (
    operation: "queue" | "send",
    output: ReadonlyArray<Llm.Output>,
    completed?: LlmState.Completion,
  ) {
    const decoded = yield* decodeOutputs(output).pipe(
      Effect.mapError((cause) => controllerError(operation, cause)),
    )
    yield* lock.withPermit(
      Effect.gen(function* () {
        const current = yield* Ref.get(state)
        const rejection = LlmState.rejectEnqueue(current, operation)
        if (rejection !== undefined) return yield* Effect.fail(rejection)
        yield* Ref.set(
          state,
          LlmState.enqueue(current, { output: decoded, completed }),
        )
        yield* drainLocked()
        yield* notify
        return undefined
      }),
    )
  })

  const queue = Effect.fn("LlmController.queue")(
    (...output: ReadonlyArray<Llm.Output>) => enqueue("queue", output),
  )

  const send = Effect.fn("LlmController.send")(function* (
    ...output: ReadonlyArray<Llm.Output>
  ) {
    const completed = yield* Deferred.make<void, LlmControllerError>()
    yield* enqueue("send", output, completed)
    yield* Deferred.await(completed).pipe(
      Effect.onInterrupt(() =>
        lock.withPermit(
          Effect.gen(function* () {
            yield* Ref.update(state, (current) =>
              LlmState.abandonSend(current, completed),
            )
            yield* notify
          }),
        ),
      ),
    )
    yield* flushListeners
  })

  const serve = Effect.fn("LlmController.serve")(
    (handler: LlmState.ServeHandler) =>
      lock.withPermit(
        Effect.gen(function* () {
          const current = yield* Ref.get(state)
          const rejection = LlmState.rejectServe(current)
          if (rejection !== undefined) return yield* Effect.fail(rejection)
          yield* Ref.set(state, LlmState.serve(current, handler))
          yield* drainLocked()
          yield* notify
          return undefined
        }),
      ),
  )

  const title = Effect.fn("LlmController.title")(
    (handler: LlmState.TitleHandler) =>
      lock.withPermit(
        Effect.gen(function* () {
          const current = yield* Ref.get(state)
          const rejection = LlmState.rejectTitle(current)
          if (rejection !== undefined) return yield* Effect.fail(rejection)
          yield* Ref.set(state, LlmState.configureTitle(current, handler))
          yield* notify
          return undefined
        }),
      ),
  )

  const calls = Effect.fn("LlmController.calls")(function* () {
    const current = yield* Ref.get(state)
    return current.requests.map((request) => LlmState.callInfo(request))
  })

  const take = Effect.fn("LlmController.take")(function* (call?: string) {
    while (true) {
      const step = yield* lock.withPermit(
        Effect.gen(function* () {
          const current = yield* Ref.get(state)
          if (current.failure !== undefined)
            return { _tag: "Fail" as const, error: current.failure }
          const match =
            call === undefined
              ? current.requests[0]
              : current.requests.find((request) => request.call === call)
          if (match !== undefined)
            return { _tag: "Done" as const, value: LlmState.callInfo(match) }
          if (call !== undefined) {
            const classification = LlmState.callState(current, call)
            if (classification === "invalid")
              return {
                _tag: "Fail" as const,
                error: new LlmCallError({
                  call,
                  reason: "unknown",
                  message: `unknown LLM call ${call}`,
                }),
              }
            if (classification === "answered")
              return {
                _tag: "Fail" as const,
                error: new LlmCallError({
                  call,
                  reason: "answered",
                  message: `LLM call ${call} was already answered`,
                }),
              }
          }
          if (current.settling || current.settled)
            return {
              _tag: "Fail" as const,
              error: controllerError(
                "take",
                current.settled
                  ? "LLM controller is settled"
                  : "LLM controller is settling",
              ),
            }
          const waiter = yield* Ref.get(changeSignal)
          return { _tag: "Wait" as const, waiter }
        }),
      )
      switch (step._tag) {
        case "Done":
          return step.value
        case "Fail":
          return yield* Effect.fail(step.error)
        case "Wait":
          yield* Deferred.await(step.waiter)
      }
    }
  })

  const listen = Effect.fn("LlmController.listen")(function* (
    listener: Listener,
  ) {
    yield* lock.withPermit(
      Ref.update(listenersRef, (current) => [...current, listener]),
    )
  })

  const respond = Effect.fn("LlmController.respond")(function* (
    call: string,
    output: Iterable<Llm.Output> | Stream.Stream<Llm.Output>,
  ) {
    const response = yield* toResponse(output)
    yield* lock.withPermit(
      Effect.gen(function* () {
        const current = yield* Ref.get(state)
        const rejection = LlmState.rejectRespond(current, call)
        if (rejection !== undefined) return yield* Effect.fail(rejection)
        const completion = yield* Deferred.make<void, LlmControllerError>()
        const [next, start] = LlmState.startCall(
          current,
          call,
          completion,
          response,
        )
        if (start === undefined)
          return yield* Effect.fail(
            new LlmCallError({
              call,
              reason: "unknown",
              message: `unknown LLM call ${call}`,
            }),
          )
        yield* Ref.set(state, next)
        const listeners = yield* Ref.get(listenersRef)
        const job: NormalJob = { ...start, completion, listeners }
        yield* emitStarted(job)
        yield* FiberSet.run(tasks, runNormal(job))
        yield* notify
        return undefined
      }),
    )
    yield* flushListeners
  })

  const inspectSettlement = Effect.gen(function* () {
    return yield* lock.withPermit(
      Effect.gen(function* () {
        const current = yield* Ref.get(state)
        const settlement = LlmState.inspectSettlement(current)
        if (!LlmState.Settlement.$is("Wait")(settlement))
          yield* Ref.set(state, LlmState.markSettled(current))
        const waiter = yield* Ref.get(changeSignal)
        return { settlement, waiter }
      }),
    )
  })

  const awaitSettlement = (): Effect.Effect<
    void,
    LlmControllerError | LlmSettlementError
  > =>
    Effect.suspend(() =>
      Effect.flatMap(
        inspectSettlement,
        ({ settlement, waiter }) =>
          LlmState.Settlement.$match(settlement, {
            Done: () => Effect.void,
            Fail: ({ error }) => Effect.fail(error),
            Wait: () => Effect.andThen(Deferred.await(waiter), awaitSettlement()),
          }),
      ),
    )

  const failSettlementTimeout = lock.withPermit(
    Effect.gen(function* () {
      const current = yield* Ref.get(state)
      const error = LlmState.settlementTimeoutError(current)
      const failure = controllerError("settle", error)
      yield* Ref.set(
        state,
        LlmState.markSettled({
          ...current,
          failure: current.failure ?? failure,
        }),
      )
      yield* failCompletions(current.sendCompletions, failure)
      yield* notify
      return error
    }),
  )

  const settle = Effect.fn("LlmController.settle")(function* () {
    yield* Effect.yieldNow
    yield* lock.withPermit(
      Effect.gen(function* () {
        yield* Ref.update(state, LlmState.beginSettling)
        yield* drainLocked()
        yield* notify
      }),
    )
    yield* Effect.gen(function* () {
      yield* awaitSettlement()
      yield* flushListeners
      // A listener may have recorded a failure while flushing.
      yield* awaitSettlement()
    }).pipe(
      Effect.timeoutOrElse({
        duration: settlementTimeout,
        orElse: () => Effect.flatMap(failSettlementTimeout, Effect.fail),
      }),
      Effect.tapError((error) =>
        error instanceof LlmSettlementError
          ? FiberSet.clear(tasks)
          : Effect.void,
      ),
    )
  })

  const shutdown = Effect.fn("LlmController.shutdown")(function* () {
    const active = yield* Ref.get(attached)
    if (active !== undefined) {
      yield* Ref.set(attached, undefined)
      yield* Scope.close(active.scope, Exit.void)
    }
    yield* lock.withPermit(
      Effect.gen(function* () {
        const current = yield* Ref.get(state)
        const failure =
          current.failure ??
          controllerError("shutdown", "LLM controller is closed")
        yield* Ref.set(state, LlmState.close(current, failure))
        yield* failCompletions(current.sendCompletions, failure)
        yield* notify
      }),
    )
    yield* FiberSet.clear(tasks)
  })

  if (initialBackend !== undefined) yield* attach(initialBackend)

  return {
    attach,
    queue,
    send,
    serve,
    title,
    calls,
    take,
    respond,
    listen,
    settle,
    shutdown,
    failure: Deferred.await(failureSignal),
  } satisfies Controller
})

/** Builds a response stream from output values. */
export const response = (
  ...output: ReadonlyArray<Llm.Output>
): LlmResponder.Response => Stream.fromIterable(output)

function isBackendConnection(
  value: BackendConnection | Options | undefined,
): value is BackendConnection {
  return value !== undefined && "rpc" in value
}

export * as LlmController from "./llm-controller.js"
