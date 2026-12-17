import * as Effect from "effect/Effect"
import type * as LlmController from "../driver/llm-controller.js"
import { LlmModeError } from "../driver/llm-errors.js"
import type * as LlmState from "../driver/llm-state.js"
import type * as Llm from "../llm/index.js"
import {
  HostError,
  type Host,
  type StepHandle,
  type StepRecorder,
} from "./types.js"

export interface LlmHostOptions {
  /** Per-backend-RPC timeout in milliseconds. */
  readonly requestTimeout?: number
  /** Time allowed for queued and active responses to settle. */
  readonly settlementTimeout?: number
}

export type LlmError = LlmState.RejectionError | HostError

export type LlmOps = {
  readonly respond: {
    readonly args: {
      readonly call: string
      readonly outputs: ReadonlyArray<Llm.Output>
    }
    readonly reply: void
  }
}

export interface LlmTitleState {
  handler: LlmState.TitleHandler | undefined
  configured: boolean
}

export interface LlmInstance {
  readonly hostId: string
  readonly controller: LlmController.Controller
  readonly recorder: StepRecorder
  readonly title: LlmTitleState
}

export interface LlmQueries {
  queue: (...outputs: ReadonlyArray<Llm.Output>) => Effect.Effect<void, LlmError>
  send: (...outputs: ReadonlyArray<Llm.Output>) => Effect.Effect<void, LlmError>
  serve: (handler: LlmState.ServeHandler) => Effect.Effect<void, LlmError>
  title: (handler: LlmState.TitleHandler) => Effect.Effect<void, LlmError>
  calls: () => Effect.Effect<ReadonlyArray<LlmController.CallInfo>>
  take: (call?: string) => Effect.Effect<LlmController.CallInfo, LlmError>
}

export interface LlmHelpers {
  respond(
    call: string,
    outputs: ReadonlyArray<Llm.Output>,
  ): Effect.Effect<void, LlmError | HostError>
}

export type LlmHost = Host<
  LlmInstance,
  LlmOps,
  LlmQueries,
  LlmHelpers,
  "auto",
  LlmError
> & {
  readonly kind: "service"
  readonly lifecycle: false
  readonly open: "auto"
}

const optionsByHost = new WeakMap<object, LlmController.Options>()

export const isLlmHost = (
  host: Host<any, any, any, any, any, any>,
): host is LlmHost => optionsByHost.has(host)

export const llmOptionsOf = (
  host: Host<any, any, any, any, any, any>,
): LlmController.Options => optionsByHost.get(host) ?? {}

const cleanOptions = (
  options: LlmHostOptions | undefined,
): LlmController.Options => ({
  ...(options?.requestTimeout === undefined
    ? {}
    : { requestTimeout: options.requestTimeout }),
  ...(options?.settlementTimeout === undefined
    ? {}
    : { settlementTimeout: options.settlementTimeout }),
})

export function llm(options?: LlmHostOptions): LlmHost {
  const hostOptions = cleanOptions(options)
  const host: LlmHost = {
    kind: "service",
    open: "auto",
    lifecycle: false,
    backgroundOps: ["respond"],
    start: (ctx) =>
      Effect.gen(function* () {
        const handles = new Map<string, { handle: StepHandle; requestId: string }>()
        const title: LlmTitleState = { handler: undefined, configured: false }
        yield* ctx.llm
          .title((request, index) =>
            Effect.gen(function* () {
              const titleText =
                title.handler === undefined
                  ? "OpenCode Drive"
                  : yield* title.handler(request, index)
              yield* ctx.recorder.event({
                host: ctx.hostId,
                name: "title",
                data: { requestId: request.id, title: titleText },
              })
              return titleText
            }),
          )
          .pipe(
            Effect.mapError((cause) =>
              cause instanceof HostError
                ? cause
                : new HostError({
                    host: ctx.hostId,
                    reason: "start-failed",
                    message: cause.message,
                  }),
            ),
          )
        yield* ctx.llm.listen({
          started: (call) =>
            Effect.gen(function* () {
              const handle = yield* ctx.recorder.reserve({
                host: ctx.hostId,
                op: "respond",
                args: { call: call.call },
              })
              handles.set(call.call, { handle, requestId: call.requestId })
            }),
          finished: (call, result) =>
            Effect.gen(function* () {
              const entry = handles.get(call.call)
              if (entry === undefined) return
              handles.delete(call.call)
              yield* ctx.recorder.complete(entry.handle, {
                args: { call: call.call, outputs: result.outputs },
                status: result.status,
                meta: { requestId: entry.requestId },
              })
            }),
        })
        return {
          hostId: ctx.hostId,
          controller: ctx.llm,
          recorder: ctx.recorder,
          title,
        }
      }),
    act: (i, op, args) => {
      switch (op) {
        case "respond": {
          const respondArgs: LlmOps["respond"]["args"] = args
          return i.controller.respond(respondArgs.call, respondArgs.outputs)
        }
        default:
          return Effect.fail(
            new HostError({
              host: i.hostId,
              reason: "unknown-op",
              message: `host "${i.hostId}" does not support op "${String(op)}"`,
            }),
          )
      }
    },
    stop: () => Effect.void,
    queries: (i) => ({
      queue: (...outputs) => i.controller.queue(...outputs),
      send: (...outputs) => i.controller.send(...outputs),
      serve: (handler) => i.controller.serve(handler),
      title: (handler) =>
        Effect.gen(function* () {
          if (i.title.configured) {
            yield* Effect.fail(
              new LlmModeError({
                operation: "title",
                message: "llm.title may only be configured once",
              }),
            )
            return
          }
          i.title.configured = true
          i.title.handler = handler
        }),
      calls: () => i.controller.calls(),
      take: (call) => i.controller.take(call),
    }),
    helpers: (bound) => ({
      respond: (call, outputs) => bound("respond", { call, outputs }),
    }),
  }
  optionsByHost.set(host, hostOptions)
  return host
}
