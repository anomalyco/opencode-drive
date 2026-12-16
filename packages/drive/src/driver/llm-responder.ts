import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import * as Llm from "../llm/index.js"
import { chunkText } from "../llm/internal.js"
import {
  supportsCapability,
  type BackendConnection,
} from "../simulation/connector.js"
import { controllerError, LlmControllerError } from "./llm-errors.js"

/**
 * The wire layer of the LLM controller: plays one `Response` stream onto a
 * backend connection as `llm.chunk` / `llm.finish` / `llm.disconnect` RPCs,
 * chunking text with optional pacing and guaranteeing a terminal event.
 */

/** A stream of simulated model output for one LLM exchange. */
export type Response = Stream.Stream<Llm.Output, LlmControllerError>

/** How a normal response ended. */
export type RespondStatus = "completed" | "interrupted" | "abandoned"

/** What a normal response actually sent and how it ended. */
export interface RespondResult {
  readonly outputs: ReadonlyArray<Llm.Output>
  readonly status: RespondStatus
}

export interface Options {
  /** Per-backend-RPC timeout in milliseconds. */
  readonly requestTimeout: number
}

export interface Responder {
  /** Plays one response for one exchange, guaranteeing a terminal event. */
  readonly respond: (
    backend: BackendConnection,
    requestId: string,
    output: Response,
  ) => Effect.Effect<RespondResult, LlmControllerError>
}

class InvocationTerminated extends Schema.TaggedError<InvocationTerminated>()(
  "InvocationTerminated",
  {},
) {}

const decodeOutput = Schema.decodeUnknownEffect(Llm.Output)

export const make = ({ requestTimeout }: Options): Responder => {
  const call = <A, E>(
    backend: BackendConnection,
    operation: string,
    requestId: string,
    effect: Effect.Effect<A, E>,
  ): Effect.Effect<A, LlmControllerError | InvocationTerminated> =>
    Effect.timeoutOrElse(effect, {
      duration: requestTimeout,
      orElse: () =>
        Effect.fail(
          new LlmControllerError({
            operation,
            requestId,
            message: `${operation} timed out after ${requestTimeout}ms`,
          }),
        ),
    }).pipe(
      Effect.catch((error) => classifyWriteFailure(backend, requestId, error)),
      Effect.mapError((cause) =>
        cause instanceof InvocationTerminated
          ? cause
          : controllerError(operation, cause, requestId),
      ),
    )

  const classifyWriteFailure = <E>(
    backend: BackendConnection,
    requestId: string,
    error: E,
  ): Effect.Effect<never, E | InvocationTerminated> =>
    Effect.gen(function* () {
      if (
        !supportsCapability(backend.compatibility, "llm.pending")
      )
        return yield* Effect.fail(error)
      const pending = yield* Effect.exit(
        backend.rpc["llm.pending"]().pipe(Effect.timeout(requestTimeout)),
      )
      if (Exit.isFailure(pending)) return yield* Effect.fail(error)
      if (pending.value.invocations.some((invocation) => invocation.id === requestId))
        return yield* Effect.fail(error)
      return yield* Effect.fail(new InvocationTerminated())
    })

  const streamDelta = Effect.fn("LlmResponder.streamDelta")(function* (
    backend: BackendConnection,
    id: string,
    type: "textDelta" | "reasoningDelta",
    text: string,
    options: Llm.StreamOptions | undefined,
  ) {
    const delay = options?.delay ?? 2
    const chunkSize = options?.chunkSize ?? 15
    const chunks = [...chunkText(text, chunkSize)]
    for (let index = 0; index < chunks.length; index++) {
      const chunk = chunks[index]
      if (chunk === undefined) continue
      yield* call(
        backend,
        "llm.chunk",
        id,
        backend.rpc["llm.chunk"]({ id, items: [{ type, text: chunk }] }),
      )
      if (index < chunks.length - 1 && delay > 0) yield* Effect.sleep(delay)
    }
  })

  const streamToolCall = Effect.fn("LlmResponder.streamToolCall")(function* (
    backend: BackendConnection,
    requestId: string,
    toolCall: Llm.ToolCall,
  ) {
    const delay = toolCall.options?.delay ?? 2
    const chunkSize = toolCall.options?.chunkSize ?? 15
    const chunks = [...chunkText(JSON.stringify(toolCall.input), chunkSize)]
    const providerNeutral = supportsCapability(
      backend.compatibility,
      "llm.tool-input-delta",
    )
    if (providerNeutral)
      yield* call(
        backend,
        "llm.chunk",
        requestId,
        backend.rpc["llm.chunk"]({
          id: requestId,
          items: [
            {
              type: "toolInputStart",
              index: toolCall.index,
              id: toolCall.id,
              name: toolCall.name,
            },
          ],
        }),
      )
    for (let index = 0; index < chunks.length; index++) {
      const text = chunks[index]
      if (text === undefined) continue
      const item = providerNeutral
        ? { type: "toolInputDelta" as const, index: toolCall.index, text }
        : {
            type: "raw" as const,
            chunk: {
              choices: [
                {
                  delta: {
                    tool_calls: [
                      index === 0
                        ? {
                            index: toolCall.index,
                            id: toolCall.id,
                            function: { name: toolCall.name, arguments: text },
                          }
                        : {
                            index: toolCall.index,
                            function: { arguments: text },
                          },
                    ],
                  },
                },
              ],
            },
          }
      yield* call(
        backend,
        "llm.chunk",
        requestId,
        backend.rpc["llm.chunk"]({
          id: requestId,
          items: [item],
        }),
      )
      if (index < chunks.length - 1 && delay > 0) yield* Effect.sleep(delay)
    }
  })

  const respond = Effect.fn("LlmResponder.respond")(function* (
    backend: BackendConnection,
    requestId: string,
    output: Response,
  ) {
    const outputs: Array<Llm.Output> = []
    let terminal = false
    let interrupted = false

    const play = Effect.gen(function* () {
      const stream = output.pipe(
        Stream.mapEffect((value) => decodeOutput(value)),
        Stream.runForEach((item) => {
          if (terminal)
            return Effect.fail(
              new LlmControllerError({
                operation: "respond",
                requestId,
                message: `LLM response ${requestId} emitted output after its terminal event`,
              }),
            )
          switch (item.type) {
            case "finish":
              terminal = true
              return call(
                backend,
                "llm.finish",
                requestId,
                backend.rpc["llm.finish"]({
                  id: requestId,
                  ...(item.reason === undefined ? {} : { reason: item.reason }),
                }),
              ).pipe(
                Effect.tap(() => Effect.sync(() => outputs.push(item))),
                Effect.asVoid,
              )
            case "disconnect":
              terminal = true
              return call(
                backend,
                "llm.disconnect",
                requestId,
                backend.rpc["llm.disconnect"]({ id: requestId }),
              ).pipe(
                Effect.tap(() => Effect.sync(() => outputs.push(item))),
                Effect.asVoid,
              )
            case "text":
              return streamDelta(
                backend,
                requestId,
                "textDelta",
                item.text,
                item.options,
              ).pipe(
                Effect.tap(() => Effect.sync(() => outputs.push(item))),
                Effect.asVoid,
              )
            case "reasoning":
              return streamDelta(
                backend,
                requestId,
                "reasoningDelta",
                item.text,
                item.options,
              ).pipe(
                Effect.tap(() => Effect.sync(() => outputs.push(item))),
                Effect.asVoid,
              )
            case "pause":
              return item.milliseconds === 0
                ? Effect.void
                : Effect.sleep(item.milliseconds)
            case "toolCall": {
              if (item.options !== undefined)
                return streamToolCall(backend, requestId, item).pipe(
                  Effect.tap(() => Effect.sync(() => outputs.push(item))),
                  Effect.asVoid,
                )
              const { options: _, ...toolCall } = item
              return call(
                backend,
                "llm.chunk",
                requestId,
                backend.rpc["llm.chunk"]({
                  id: requestId,
                  items: [toolCall],
                }),
              ).pipe(
                Effect.tap(() => Effect.sync(() => outputs.push(item))),
                Effect.asVoid,
              )
            }
            case "raw":
              return call(
                backend,
                "llm.chunk",
                requestId,
                backend.rpc["llm.chunk"]({ id: requestId, items: [item] }),
              ).pipe(
                Effect.tap(() => Effect.sync(() => outputs.push(item))),
                Effect.asVoid,
              )
          }
          return Effect.void
        }),
        Effect.catchTag("InvocationTerminated", () => {
          interrupted = true
          return Effect.void
        }),
        Effect.mapError((cause) => controllerError("respond", cause, requestId)),
      )
      yield* stream
      if (!terminal && !interrupted) {
        const finish = Llm.finish("stop")
        yield* call(
          backend,
          "llm.finish",
          requestId,
          backend.rpc["llm.finish"]({ id: requestId, reason: "stop" }),
        ).pipe(
          Effect.tap(() => Effect.sync(() => outputs.push(finish))),
          Effect.catchTag("InvocationTerminated", () => {
            interrupted = true
            return Effect.void
          }),
          Effect.asVoid,
        )
      }
      return {
        outputs: [...outputs],
        status: interrupted ? ("interrupted" as const) : ("completed" as const),
      }
    })

    return yield* Effect.raceFirst(
      play,
      backend.closed.pipe(
        Effect.map(() => ({
          outputs: [...outputs],
          status: "abandoned" as const,
        })),
      ),
    )
  })

  return { respond }
}
