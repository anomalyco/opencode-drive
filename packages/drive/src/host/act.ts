import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Ref from "effect/Ref"
import * as Semaphore from "effect/Semaphore"
import * as OpenCodeUi from "../driver/ui.js"
import {
  HostError,
  type Host,
  type RecordedAction,
  type StepRecorder,
} from "./types.js"

export interface HostSlot {
  readonly host: Host<any, any, any, any, any, any>
  readonly instances: Ref.Ref<Option.Option<unknown>>
}

export interface EnvironmentAct {
  act(op: string, args: unknown): Effect.Effect<unknown, unknown>
}

export interface MakeActOptions {
  readonly slots: ReadonlyMap<string, HostSlot>
  readonly environment: EnvironmentAct
  readonly recorder: StepRecorder
  readonly onTimeout?: (error: OpenCodeUi.UiTimeoutError) => Effect.Effect<void>
}

export interface ActAction {
  readonly host: string
  readonly op: string
  readonly args?: unknown
}

export const guardTimeout = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  onTimeout: ((error: OpenCodeUi.UiTimeoutError) => Effect.Effect<void>) | undefined,
): Effect.Effect<A, E, R> =>
  onTimeout === undefined
    ? effect
    : effect.pipe(
        Effect.tapError((cause) =>
          cause instanceof OpenCodeUi.UiTimeoutError
            ? onTimeout(cause).pipe(Effect.ignore)
            : Effect.void,
        ),
      )

export const makeAct = Effect.fn("Hosts.makeAct")(function* (
  options: MakeActOptions,
) {
  const semaphore = yield* Semaphore.make(1)
  const dispatch = (action: ActAction) =>
    Effect.gen(function* () {
      if (action.host === "env")
        return yield* options.environment.act(action.op, action.args)
      const slot = options.slots.get(action.host)
      if (slot === undefined)
        return yield* Effect.fail(
          new HostError({
            host: action.host,
            reason: "not-open",
            message: `host "${action.host}" is not open`,
          }),
        )
      const instance = yield* Ref.get(slot.instances)
      if (Option.isNone(instance))
        return yield* Effect.fail(
          new HostError({
            host: action.host,
            reason: "not-open",
            message: `host "${action.host}" is not open`,
          }),
        )
      return yield* slot.host.act(instance.value, action.op, action.args)
    })
  const refine = (
    action: ActAction,
    slot: HostSlot | undefined,
  ): Effect.Effect<unknown> => {
    if (action.host === "env" || slot?.host.refineAction === undefined)
      return Effect.succeed(undefined)
    return Effect.gen(function* () {
      const instance = yield* Ref.get(slot.instances)
      if (Option.isNone(instance)) return undefined
      return yield* slot.host
        .refineAction!(instance.value, action.op, action.args)
        .pipe(Effect.catchCause(() => Effect.succeed(undefined)))
    })
  }
  return (action: ActAction): Effect.Effect<unknown, unknown> => {
    const recorded: RecordedAction =
      action.args === undefined
        ? { host: action.host, op: action.op }
        : { host: action.host, op: action.op, args: action.args }
    const apply = guardTimeout(dispatch(action), options.onTimeout)
    const slot = options.slots.get(action.host)
    const background =
      action.host !== "env" &&
      slot !== undefined &&
      slot.host.backgroundOps !== undefined &&
      slot.host.backgroundOps.includes(action.op)
    // Background ops (LLM answers, tool handles) never take the foreground
    // semaphore. Their successful steps are reserved/completed by the host;
    // a failure before any step is reserved is recorded like a foreground step.
    if (background)
      return Effect.suspend(() =>
        apply.pipe(
          Effect.matchCauseEffect({
            onFailure: (cause) =>
              options.recorder.step(recorded, Effect.failCause(cause)),
            onSuccess: Effect.succeed,
          }),
        ),
      )
    return semaphore.withPermit(
      Effect.suspend(() =>
        Effect.gen(function* () {
          const refined = yield* refine(action, slot)
          const enriched =
            refined === undefined
              ? recorded
              : { host: recorded.host, op: recorded.op, args: refined }
          return yield* options.recorder.step(enriched, apply)
        }),
      ),
    )
  }
})
