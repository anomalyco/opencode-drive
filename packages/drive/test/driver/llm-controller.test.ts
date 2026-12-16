import { describe, expect, it, vi } from "@effect/vitest"
import { Deferred, Effect, Fiber, Stream } from "effect"
import { TestClock } from "effect/testing"
import * as LlmController from "../../src/driver/llm-controller.js"
import * as Llm from "../../src/llm/index.js"
import * as SimulationConnector from "../../src/simulation/connector.js"
import { sendError, sendResult, startTransportPeer } from "../simulation/transport-peer.js"

const request = {
  id: "exchange-1",
  url: "https://api.openai.com/v1/responses",
  body: { model: "test-model" },
}

describe("LlmController", () => {
  it.live("preserves response state across backend generations", () => {
    const peer = (id: string) =>
      startTransportPeer(({ request: frame, socket }) => {
        if (frame.method === "llm.attach")
          socket.send(
            JSON.stringify({
              jsonrpc: "2.0",
              method: "llm.request",
              params: { ...request, id },
            }),
          )
        sendResult(
          socket,
          frame,
          frame.method === "llm.attach" ? { attached: true } : { ok: true },
        )
      })
    const first = peer("generation-1")
    const second = peer("generation-2")

    return Effect.gen(function* () {
      yield* Effect.addFinalizer(() =>
        Effect.promise(() => Promise.all([first.stop(), second.stop()])),
      )
      const llm = yield* LlmController.make()
      const firstBackend = yield* SimulationConnector.backend(first.url)
      const firstAttachment = yield* llm.attach(firstBackend)
      yield* llm.send(Llm.text("first", { delay: 0 }))
      yield* firstAttachment.detach()

      const secondBackend = yield* SimulationConnector.backend(second.url)
      yield* llm.attach(secondBackend)
      yield* llm.send(Llm.text("second", { delay: 0 }))
      yield* llm.settle()

      expect(
        first.received.some(({ request: frame }) =>
          JSON.stringify(frame).includes("first"),
        ),
      ).toBe(true)
      expect(
        second.received.some(({ request: frame }) =>
          JSON.stringify(frame).includes("second"),
        ),
      ).toBe(true)
    })
  })

  it.live("queues and streams one future response", () => {
    const peer = startTransportPeer(({ request: frame, socket }) => {
      if (frame.method === "llm.attach")
        socket.send(
          JSON.stringify({
            jsonrpc: "2.0",
            method: "llm.request",
            params: request,
          }),
        )
      sendResult(socket, frame, frame.method === "llm.attach" ? { attached: true } : { ok: true })
    })

    return Effect.gen(function* () {
      yield* Effect.addFinalizer(() => Effect.promise(() => peer.stop()))
      const backend = yield* SimulationConnector.backend(peer.url)
      const llm = yield* LlmController.make(backend)
      yield* llm.queue(Llm.text("hello", { delay: 0, chunkSize: 100 }), Llm.finish("length"))
      yield* llm.settle()

      expect(peer.received.map(({ request }) => request)).toEqual([
        { jsonrpc: "2.0", id: 1, method: "llm.attach" },
        {
          jsonrpc: "2.0",
          id: 2,
          method: "llm.chunk",
          params: {
            id: "exchange-1",
            items: [{ type: "textDelta", text: "hello" }],
          },
        },
        {
          jsonrpc: "2.0",
          id: 3,
          method: "llm.finish",
          params: { id: "exchange-1", reason: "length" },
        },
      ])
    })
  })

  it.live("streams tool call input as provider-neutral deltas", () => {
    const random = vi.spyOn(Math, "random").mockReturnValue(0.5)
    const peer = startTransportPeer(({ request: frame, socket }) => {
      if (frame.method === "llm.attach")
        socket.send(
          JSON.stringify({
            jsonrpc: "2.0",
            method: "llm.request",
            params: request,
          }),
        )
      sendResult(socket, frame, frame.method === "llm.attach" ? { attached: true } : { ok: true })
    })

    return Effect.gen(function* () {
      yield* Effect.addFinalizer(() => Effect.sync(() => random.mockRestore()))
      yield* Effect.addFinalizer(() => Effect.promise(() => peer.stop()))
      const backend = yield* SimulationConnector.backend(peer.url)
      const llm = yield* LlmController.make(backend)
      yield* llm.queue(
        Llm.toolCall(
          {
            index: 0,
            id: "call_1",
            name: "lookup",
            input: { query: "weather" },
          },
          { delay: 0, chunkSize: 10 },
        ),
        Llm.finish("tool-calls"),
      )
      yield* llm.settle()

      const chunks = peer.received
        .map(({ request: frame }) => frame)
        .filter((frame) => frame.method === "llm.chunk")
      expect(chunks).toEqual([
        expect.objectContaining({
          params: {
            id: "exchange-1",
            items: [
              {
                type: "toolInputStart",
                index: 0,
                id: "call_1",
                name: "lookup",
              },
            ],
          },
        }),
        expect.objectContaining({
          params: {
            id: "exchange-1",
            items: [
              {
                type: "toolInputDelta",
                index: 0,
                text: '{"query":"',
              },
            ],
          },
        }),
        expect.objectContaining({
          params: {
            id: "exchange-1",
            items: [
              {
                type: "toolInputDelta",
                index: 0,
                text: 'weather"}',
              },
            ],
          },
        }),
      ])
    })
  })

  it.live("falls back to OpenAI deltas when partial tool input is unavailable", () => {
    const peer = startTransportPeer(
      ({ request: frame, socket }) => {
        if (frame.method === "llm.attach")
          socket.send(
            JSON.stringify({
              jsonrpc: "2.0",
              method: "llm.request",
              params: request,
            }),
          )
        sendResult(
          socket,
          frame,
          frame.method === "llm.attach" ? { attached: true } : { ok: true },
        )
      },
      {
        capabilities: (offered) =>
          offered.filter((capability) => capability !== "llm.tool-input-delta"),
      },
    )

    return Effect.gen(function* () {
      yield* Effect.addFinalizer(() => Effect.promise(() => peer.stop()))
      const backend = yield* SimulationConnector.backend(peer.url)
      const llm = yield* LlmController.make(backend)
      yield* llm.queue(
        Llm.toolCall(
          {
            index: 0,
            id: "call_legacy",
            name: "lookup",
            input: { query: "weather" },
          },
          { delay: 0, chunkSize: 100 },
        ),
        Llm.finish("tool-calls"),
      )
      yield* llm.settle()

      const chunk = peer.received.find(
        ({ request: frame }) => frame.method === "llm.chunk",
      )?.request
      expect(chunk).toMatchObject({
        params: {
          id: "exchange-1",
          items: [
            {
              type: "raw",
              chunk: {
                choices: [
                  {
                    delta: {
                      tool_calls: [
                        {
                          index: 0,
                          id: "call_legacy",
                          function: {
                            name: "lookup",
                            arguments: '{"query":"weather"}',
                          },
                        },
                      ],
                    },
                  },
                ],
              },
            },
          ],
        },
      })
    })
  })

  it.live("serves requests and keeps titles outside normal sequencing", () => {
    const random = vi.spyOn(Math, "random").mockReturnValue(0.5)
    const titleRequest = {
      ...request,
      id: "title-1",
      body: {
        messages: [
          {
            role: "system",
            content: "You are a title generator. Generate a title.",
          },
        ],
      },
    }
    const chunksSent = Promise.withResolvers<void>()
    let chunkCount = 0
    const peer = startTransportPeer(({ request: frame, socket }) => {
      if (frame.method === "llm.chunk" && ++chunkCount === 2) chunksSent.resolve()
      sendResult(socket, frame, frame.method === "llm.attach" ? { attached: true } : { ok: true })
    })

    return Effect.gen(function* () {
      yield* Effect.addFinalizer(() => Effect.sync(() => random.mockRestore()))
      yield* Effect.addFinalizer(() => Effect.promise(() => peer.stop()))
      const backend = yield* SimulationConnector.backend(peer.url)
      const llm = yield* LlmController.make(backend)
      yield* llm.title(() => Effect.succeed("A concise title"))
      yield* llm.serve(() => LlmController.response(Llm.text("served", { delay: 0, chunkSize: 100 })))
      const attached = peer.received[0]
      if (attached === undefined)
        return yield* Effect.dieMessage("llm.attach was not received")
      const socket = attached.socket
      for (const params of [titleRequest, request])
        socket.send(
          JSON.stringify({
            jsonrpc: "2.0",
            method: "llm.request",
            params,
          }),
        )
      yield* Effect.promise(() => chunksSent.promise)
      yield* llm.settle()

      const chunks = peer.received.map(({ request }) => request).filter((frame) => frame.method === "llm.chunk")
      expect(chunks).toHaveLength(2)
      expect(chunks).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            params: {
              id: "title-1",
              items: [{ type: "textDelta", text: "A concise title" }],
            },
          }),
          expect.objectContaining({
            params: {
              id: "exchange-1",
              items: [{ type: "textDelta", text: "served" }],
            },
          }),
        ]),
      )
    })
  })

  it.live("fails settlement for output after a terminal event", () => {
    const peer = startTransportPeer(({ request: frame, socket }) => {
      if (frame.method === "llm.attach")
        socket.send(
          JSON.stringify({
            jsonrpc: "2.0",
            method: "llm.request",
            params: request,
          }),
        )
      sendResult(socket, frame, frame.method === "llm.attach" ? { attached: true } : { ok: true })
    })

    return Effect.gen(function* () {
      yield* Effect.addFinalizer(() => Effect.promise(() => peer.stop()))
      const backend = yield* SimulationConnector.backend(peer.url)
      const llm = yield* LlmController.make(backend)
      yield* llm.queue(Llm.finish(), Llm.text("too late", { delay: 0 }))
      const error = yield* llm.settle().pipe(Effect.flip)
      expect(error).toMatchObject({
        _tag: "LlmControllerError",
        operation: "respond",
        requestId: "exchange-1",
      })
      expect(error.message).toContain("after its terminal event")
    })
  })

  it.live("settles when pending confirms an invocation was terminated externally", () => {
    let chunks = 0
    const peer = startTransportPeer(({ request: frame, socket }) => {
      if (frame.method === "llm.attach") {
        socket.send(
          JSON.stringify({
            jsonrpc: "2.0",
            method: "llm.request",
            params: request,
          }),
        )
        return sendResult(socket, frame, { attached: true })
      }
      if (frame.method === "llm.chunk" && ++chunks === 2)
        return sendError(socket, frame, "Simulated provider invocation not found or already finished: exchange-1")
      if (frame.method === "llm.pending")
        return sendResult(socket, frame, { invocations: [] })
      sendResult(socket, frame, { ok: true })
    })

    return Effect.gen(function* () {
      yield* Effect.addFinalizer(() => Effect.promise(() => peer.stop()))
      const backend = yield* SimulationConnector.backend(peer.url)
      const llm = yield* LlmController.make(backend)
      yield* llm.queue(
        Llm.text("first", { delay: 0, chunkSize: 100 }),
        Llm.text("second", { delay: 0, chunkSize: 100 }),
      )
      yield* llm.settle()

      expect(peer.received.map(({ request: frame }) => frame.method)).toEqual([
        "llm.attach",
        "llm.chunk",
        "llm.chunk",
        "llm.pending",
      ])
    })
  })

  it.live("preserves a write failure while the invocation is still pending", () => {
    const peer = startTransportPeer(({ request: frame, socket }) => {
      if (frame.method === "llm.attach") {
        socket.send(
          JSON.stringify({
            jsonrpc: "2.0",
            method: "llm.request",
            params: request,
          }),
        )
        return sendResult(socket, frame, { attached: true })
      }
      if (frame.method === "llm.chunk") return sendError(socket, frame, "chunk rejected")
      if (frame.method === "llm.pending")
        return sendResult(socket, frame, { invocations: [request] })
      sendResult(socket, frame, { ok: true })
    })

    return Effect.gen(function* () {
      yield* Effect.addFinalizer(() => Effect.promise(() => peer.stop()))
      const backend = yield* SimulationConnector.backend(peer.url)
      const llm = yield* LlmController.make(backend)
      yield* llm.queue(Llm.text("rejected", { delay: 0, chunkSize: 100 }))
      const error = yield* llm.settle().pipe(Effect.flip)

      expect(error).toMatchObject({
        _tag: "LlmControllerError",
        operation: "llm.chunk",
        requestId: "exchange-1",
      })
      expect(error.message).toContain("chunk rejected")
    })
  })

  it.effect("reports unused queued responses at settlement", () => {
    const peer = startTransportPeer(({ request: frame, socket }) =>
      sendResult(socket, frame, frame.method === "llm.attach" ? { attached: true } : { ok: true }),
    )

    return Effect.gen(function* () {
      yield* Effect.addFinalizer(() => Effect.promise(() => peer.stop()))
      const backend = yield* SimulationConnector.backend(peer.url)
      const llm = yield* LlmController.make(backend, {
        settlementTimeout: 20,
      })
      yield* llm.queue(Llm.text("unused"))
      const settlement = yield* Effect.forkChild(llm.settle().pipe(Effect.flip))
      yield* TestClock.adjust(20)
      const error = yield* Fiber.join(settlement)
      expect(error).toBeInstanceOf(LlmController.LlmSettlementError)
      expect(error).toMatchObject({
        unusedResponses: 1,
        unexpectedRequests: 0,
      })
    })
  })

  it.live("send waits until its response is accepted", () => {
    const peer = startTransportPeer(({ request: frame, socket }) => {
      if (frame.method === "llm.attach")
        socket.send(
          JSON.stringify({
            jsonrpc: "2.0",
            method: "llm.request",
            params: request,
          }),
        )
      sendResult(socket, frame, frame.method === "llm.attach" ? { attached: true } : { ok: true })
    })

    return Effect.gen(function* () {
      yield* Effect.addFinalizer(() => Effect.promise(() => peer.stop()))
      const backend = yield* SimulationConnector.backend(peer.url)
      const llm = yield* LlmController.make(backend)
      yield* llm.send(Llm.raw({ accepted: true }))
      yield* llm.settle()
      expect(peer.received.some(({ request }) => request.method === "llm.finish")).toBe(true)
    })
  })

  it.live("serves a request that arrived before serve mode was selected", () => {
    const peer = startTransportPeer(({ request: frame, socket }) => {
      if (frame.method === "llm.attach")
        socket.send(
          JSON.stringify({
            jsonrpc: "2.0",
            method: "llm.request",
            params: request,
          }),
        )
      sendResult(socket, frame, frame.method === "llm.attach" ? { attached: true } : { ok: true })
    })

    return Effect.gen(function* () {
      yield* Effect.addFinalizer(() => Effect.promise(() => peer.stop()))
      const backend = yield* SimulationConnector.backend(peer.url)
      const llm = yield* LlmController.make(backend)
      yield* Effect.yieldNow
      yield* llm.serve(() =>
        LlmController.response(
          Llm.text("late serve", { delay: 0, chunkSize: 100 }),
        ),
      )
      yield* llm.settle()
      expect(
        peer.received.some(
          ({ request }) =>
            request.method === "llm.chunk" &&
            JSON.stringify(request.params).includes("late serve"),
        ),
      ).toBe(true)
    })
  })

  it.live("reports defects thrown by serve handlers", () => {
    const peer = startTransportPeer(({ request: frame, socket }) => {
      if (frame.method === "llm.attach")
        socket.send(
          JSON.stringify({
            jsonrpc: "2.0",
            method: "llm.request",
            params: request,
          }),
        )
      sendResult(socket, frame, frame.method === "llm.attach" ? { attached: true } : { ok: true })
    })

    return Effect.gen(function* () {
      yield* Effect.addFinalizer(() => Effect.promise(() => peer.stop()))
      const backend = yield* SimulationConnector.backend(peer.url)
      const llm = yield* LlmController.make(backend)
      yield* llm.serve(() => {
        throw new Error("serve exploded")
      })
      const failure = yield* llm.settle().pipe(Effect.flip)
      expect(failure).toMatchObject({
        _tag: "LlmControllerError",
        operation: "respond",
        requestId: "exchange-1",
      })
      expect(failure.message).toContain("serve exploded")
    })
  })

  it.live("fails a pending send when the controller shuts down", () => {
    const peer = startTransportPeer(({ request: frame, socket }) =>
      sendResult(socket, frame, frame.method === "llm.attach" ? { attached: true } : { ok: true }),
    )

    return Effect.gen(function* () {
      yield* Effect.addFinalizer(() => Effect.promise(() => peer.stop()))
      const backend = yield* SimulationConnector.backend(peer.url)
      const llm = yield* LlmController.make(backend)
      const sending = yield* Effect.forkChild(
        llm.send(Llm.text("pending")).pipe(Effect.flip),
      )
      yield* Effect.yieldNow
      yield* llm.shutdown()
      const failure = yield* Fiber.join(sending)
      expect(failure).toMatchObject({
        _tag: "LlmControllerError",
        operation: "shutdown",
      })
    })
  })

  it.live("fails when the backend connection closes unexpectedly", () => {
    const peer = startTransportPeer(({ request: frame, socket }) =>
      sendResult(socket, frame, frame.method === "llm.attach" ? { attached: true } : { ok: true }),
    )

    return Effect.gen(function* () {
      const backend = yield* SimulationConnector.backend(peer.url)
      const llm = yield* LlmController.make(backend)
      yield* Effect.promise(() => peer.stop())
      yield* backend.closed
      yield* Effect.yieldNow
      const failure = yield* llm.settle().pipe(Effect.flip)
      expect(failure).toMatchObject({
        _tag: "LlmControllerError",
        operation: "backend",
      })
    })
  })
  it.live("assigns call ids on arrival, lists pending calls, and responds by id", () => {
    const titleRequest = {
      ...request,
      id: "title-1",
      body: {
        messages: [
          {
            role: "system",
            content: "You are a title generator. Generate a title.",
          },
        ],
      },
    }
    const secondRequest = { ...request, id: "exchange-2" }
    const peer = startTransportPeer(({ request: frame, socket }) => {
      if (frame.method === "llm.attach")
        return sendResult(socket, frame, { attached: true })
      sendResult(socket, frame, { ok: true })
    })

    return Effect.gen(function* () {
      yield* Effect.addFinalizer(() => Effect.promise(() => peer.stop()))
      const backend = yield* SimulationConnector.backend(peer.url)
      const llm = yield* LlmController.make(backend)
      const attached = peer.received[0]
      if (attached === undefined)
        return yield* Effect.dieMessage("llm.attach was not received")
      for (const params of [titleRequest, request, secondRequest])
        attached.socket.send(
          JSON.stringify({
            jsonrpc: "2.0",
            method: "llm.request",
            params,
          }),
        )

      const first = yield* llm.take("llm#1")
      const second = yield* llm.take("llm#2")
      expect(first).toEqual({
        call: "llm#1",
        requestId: "exchange-1",
        request,
      })
      expect(second).toEqual({
        call: "llm#2",
        requestId: "exchange-2",
        request: secondRequest,
      })
      expect(yield* llm.calls()).toEqual([first, second])

      const unknown = yield* llm
        .respond("llm#9", [Llm.text("nobody", { delay: 0 })])
        .pipe(Effect.flip)
      expect(unknown).toMatchObject({
        _tag: "LlmCallError",
        call: "llm#9",
        reason: "unknown",
      })

      yield* llm.respond("llm#1", [
        Llm.text("one", { delay: 0, chunkSize: 100 }),
      ])
      const repeated = yield* llm
        .respond("llm#1", [Llm.text("again", { delay: 0 })])
        .pipe(Effect.flip)
      expect(repeated).toMatchObject({
        _tag: "LlmCallError",
        call: "llm#1",
        reason: "answered",
      })
      yield* llm.respond(
        "llm#2",
        LlmController.response(Llm.text("two", { delay: 0, chunkSize: 100 })),
      )
      yield* llm.settle()

      const chunks = peer.received
        .map(({ request: frame }) => frame)
        .filter((frame) => frame.method === "llm.chunk")
      expect(chunks).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            params: {
              id: "exchange-1",
              items: [{ type: "textDelta", text: "one" }],
            },
          }),
          expect.objectContaining({
            params: {
              id: "exchange-2",
              items: [{ type: "textDelta", text: "two" }],
            },
          }),
        ]),
      )
    })
  })

  it.live("take waits for the next or a named pending call", () => {
    const secondRequest = { ...request, id: "exchange-2" }
    const peer = startTransportPeer(({ request: frame, socket }) => {
      sendResult(
        socket,
        frame,
        frame.method === "llm.attach" ? { attached: true } : { ok: true },
      )
    })

    return Effect.gen(function* () {
      yield* Effect.addFinalizer(() => Effect.promise(() => peer.stop()))
      const backend = yield* SimulationConnector.backend(peer.url)
      const llm = yield* LlmController.make(backend)
      const attached = peer.received[0]
      if (attached === undefined)
        return yield* Effect.dieMessage("llm.attach was not received")

      const next = yield* Effect.forkChild(llm.take())
      const named = yield* Effect.forkChild(llm.take("llm#2"))
      yield* Effect.yieldNow
      attached.socket.send(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "llm.request",
          params: request,
        }),
      )
      const first = yield* Fiber.join(next)
      expect(first.call).toBe("llm#1")

      attached.socket.send(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "llm.request",
          params: secondRequest,
        }),
      )
      const second = yield* Fiber.join(named)
      expect(second).toMatchObject({
        call: "llm#2",
        requestId: "exchange-2",
      })
      expect(yield* llm.calls()).toEqual([
        first,
        { call: "llm#2", requestId: "exchange-2", request: secondRequest },
      ])

      yield* llm.respond("llm#1", [Llm.text("a", { delay: 0, chunkSize: 100 })])
      yield* llm.respond("llm#2", [Llm.text("b", { delay: 0, chunkSize: 100 })])
      yield* llm.settle()
    })
  })

  it.live("listens for started and finished answers with outputs including synthetic finish", () => {
    const titleRequest = {
      ...request,
      id: "title-1",
      body: {
        messages: [
          {
            role: "system",
            content: "You are a title generator. Generate a title.",
          },
        ],
      },
    }
    const secondRequest = { ...request, id: "exchange-2" }
    const peer = startTransportPeer(({ request: frame, socket }) => {
      if (frame.method === "llm.attach") {
        for (const params of [titleRequest, request, secondRequest])
          socket.send(
            JSON.stringify({
              jsonrpc: "2.0",
              method: "llm.request",
              params,
            }),
          )
      }
      sendResult(
        socket,
        frame,
        frame.method === "llm.attach" ? { attached: true } : { ok: true },
      )
    })

    return Effect.gen(function* () {
      yield* Effect.addFinalizer(() => Effect.promise(() => peer.stop()))
      const backend = yield* SimulationConnector.backend(peer.url)
      const llm = yield* LlmController.make(backend)
      const startedA: Array<{ call: string; requestId: string }> = []
      const finishedA: Array<{
        call: { call: string; requestId: string }
        result: { outputs: ReadonlyArray<Llm.Output>; status: string }
      }> = []
      const startedB: Array<{ call: string; requestId: string }> = []
      const finishedB: Array<{
        call: { call: string; requestId: string }
        result: { outputs: ReadonlyArray<Llm.Output>; status: string }
      }> = []
      const started = (
        target: Array<{ call: string; requestId: string }>,
      ) => (call: { call: string; requestId: string }) =>
        Effect.gen(function* () {
          target.push(call)
          yield* llm.calls()
          yield* llm.listen({
            started: () => Effect.void,
            finished: () => Effect.void,
          })
        })
      yield* llm.listen({
        started: started(startedA),
        finished: (call, result) =>
          Effect.sync(() => {
            finishedA.push({ call, result })
          }),
      })
      yield* llm.listen({
        started: started(startedB),
        finished: (call, result) =>
          Effect.sync(() => {
            finishedB.push({ call, result })
          }),
      })

      yield* llm.take("llm#2")
      yield* llm.queue(Llm.text("queued", { delay: 0, chunkSize: 100 }))
      yield* llm.respond("llm#2", [
        Llm.text("direct", { delay: 0, chunkSize: 100 }),
      ])
      yield* llm.settle()

      expect(startedA).toEqual(
        expect.arrayContaining([
          { call: "llm#1", requestId: "exchange-1" },
          { call: "llm#2", requestId: "exchange-2" },
        ]),
      )
      expect(startedA).toHaveLength(2)
      expect(startedB).toHaveLength(2)
      expect(finishedA).toHaveLength(2)
      expect(finishedB).toHaveLength(2)
      expect(
        finishedA.find((event) => event.call.call === "llm#1")?.result,
      ).toEqual({
        outputs: [
          Llm.text("queued", { delay: 0, chunkSize: 100 }),
          Llm.finish("stop"),
        ],
        status: "completed",
      })
      expect(
        finishedA.find((event) => event.call.call === "llm#2")?.result,
      ).toEqual({
        outputs: [
          Llm.text("direct", { delay: 0, chunkSize: 100 }),
          Llm.finish("stop"),
        ],
        status: "completed",
      })
    })
  })

  it.live("listens for served answers", () => {
    const peer = startTransportPeer(({ request: frame, socket }) => {
      if (frame.method === "llm.attach")
        socket.send(
          JSON.stringify({
            jsonrpc: "2.0",
            method: "llm.request",
            params: request,
          }),
        )
      sendResult(
        socket,
        frame,
        frame.method === "llm.attach" ? { attached: true } : { ok: true },
      )
    })

    return Effect.gen(function* () {
      yield* Effect.addFinalizer(() => Effect.promise(() => peer.stop()))
      const backend = yield* SimulationConnector.backend(peer.url)
      const llm = yield* LlmController.make(backend)
      const started: Array<{ call: string; requestId: string }> = []
      const finished: Array<{
        call: { call: string; requestId: string }
        result: { outputs: ReadonlyArray<Llm.Output>; status: string }
      }> = []
      yield* llm.listen({
        started: (call) =>
          Effect.sync(() => {
            started.push(call)
          }),
        finished: (call, result) =>
          Effect.sync(() => {
            finished.push({ call, result })
          }),
      })
      yield* llm.serve(() =>
        LlmController.response(
          Llm.text("served", { delay: 0, chunkSize: 100 }),
        ),
      )
      yield* llm.settle()

      expect(started).toEqual([{ call: "llm#1", requestId: "exchange-1" }])
      expect(finished).toEqual([
        {
          call: { call: "llm#1", requestId: "exchange-1" },
          result: {
            outputs: [
              Llm.text("served", { delay: 0, chunkSize: 100 }),
              Llm.finish("stop"),
            ],
            status: "completed",
          },
        },
      ])
    })
  })

  it.live("reports interrupted answers when OpenCode cancels the invocation", () => {
    const peer = startTransportPeer(({ request: frame, socket }) => {
      if (frame.method === "llm.attach") {
        socket.send(
          JSON.stringify({
            jsonrpc: "2.0",
            method: "llm.request",
            params: request,
          }),
        )
        return sendResult(socket, frame, { attached: true })
      }
      if (frame.method === "llm.chunk")
        return sendError(
          socket,
          frame,
          "Simulated provider invocation not found or already finished: exchange-1",
        )
      if (frame.method === "llm.pending")
        return sendResult(socket, frame, { invocations: [] })
      sendResult(socket, frame, { ok: true })
    })

    return Effect.gen(function* () {
      yield* Effect.addFinalizer(() => Effect.promise(() => peer.stop()))
      const backend = yield* SimulationConnector.backend(peer.url)
      const llm = yield* LlmController.make(backend)
      const finished: Array<{
        call: { call: string; requestId: string }
        result: { outputs: ReadonlyArray<Llm.Output>; status: string }
      }> = []
      yield* llm.listen({
        started: () => Effect.void,
        finished: (call, result) =>
          Effect.sync(() => {
            finished.push({ call, result })
          }),
      })
      yield* llm.queue(Llm.text("cancelled", { delay: 0, chunkSize: 100 }))
      yield* llm.settle()

      expect(finished).toEqual([
        {
          call: { call: "llm#1", requestId: "exchange-1" },
          result: { outputs: [], status: "interrupted" },
        },
      ])
      expect(
        peer.received.some(({ request: frame }) => frame.method === "llm.finish"),
      ).toBe(false)
    })
  })

  it.live("reports abandoned answers when the backend detaches mid-stream", () => {
    const peer = startTransportPeer(({ request: frame, socket }) => {
      if (frame.method === "llm.attach") {
        socket.send(
          JSON.stringify({
            jsonrpc: "2.0",
            method: "llm.request",
            params: request,
          }),
        )
        return sendResult(socket, frame, { attached: true })
      }
      if (frame.method === "llm.pending")
        return sendResult(socket, frame, { invocations: [] })
      sendResult(socket, frame, { ok: true })
    })
    let stopped = false
    const stopPeer = () => {
      if (stopped) return
      stopped = true
      peer.stop()
    }

    return Effect.gen(function* () {
      yield* Effect.addFinalizer(() => Effect.sync(() => stopPeer()))
      const backend = yield* SimulationConnector.backend(peer.url)
      const llm = yield* LlmController.make()
      const attachment = yield* llm.attach(backend)
      const afterFirst = yield* Deferred.make<void>()
      const gate = yield* Deferred.make<void>()
      const finished: Array<{
        call: { call: string; requestId: string }
        result: { outputs: ReadonlyArray<Llm.Output>; status: string }
      }> = []
      yield* llm.listen({
        started: () => Effect.void,
        finished: (call, result) =>
          Effect.sync(() => {
            finished.push({ call, result })
          }),
      })
      yield* llm.serve(() =>
        Stream.make(Llm.text("first", { delay: 0, chunkSize: 100 })).pipe(
          Stream.concat(
            Stream.fromEffect(
              Deferred.succeed(afterFirst, undefined).pipe(
                Effect.andThen(Deferred.await(gate)),
                Effect.as(Llm.pause(0)),
              ),
            ),
          ),
        ),
      )
      yield* Deferred.await(afterFirst)
      yield* attachment.detach()
      stopPeer()
      yield* llm.settle()

      expect(finished).toEqual([
        {
          call: { call: "llm#1", requestId: "exchange-1" },
          result: {
            outputs: [Llm.text("first", { delay: 0, chunkSize: 100 })],
            status: "abandoned",
          },
        },
      ])
      expect(
        peer.received.some(({ request: frame }) => frame.method === "llm.finish"),
      ).toBe(false)
    })
  })

  it.live("fails settlement on an unanswered request with no mode set", () => {
    const peer = startTransportPeer(({ request: frame, socket }) => {
      if (frame.method === "llm.attach")
        socket.send(
          JSON.stringify({
            jsonrpc: "2.0",
            method: "llm.request",
            params: request,
          }),
        )
      sendResult(
        socket,
        frame,
        frame.method === "llm.attach" ? { attached: true } : { ok: true },
      )
    })

    return Effect.gen(function* () {
      yield* Effect.addFinalizer(() => Effect.promise(() => peer.stop()))
      const backend = yield* SimulationConnector.backend(peer.url)
      const llm = yield* LlmController.make(backend)
      const pending = yield* llm.take()
      expect(pending.call).toBe("llm#1")
      const error = yield* llm.settle().pipe(Effect.flip)
      expect(error).toBeInstanceOf(LlmController.LlmSettlementError)
      expect(error).toMatchObject({
        unusedResponses: 0,
        unexpectedRequests: 1,
      })
    })
  })

  it.live("records synchronous listener failures without killing the dispatcher", () => {
    const peer = startTransportPeer(({ request: frame, socket }) => {
      if (frame.method === "llm.attach")
        socket.send(
          JSON.stringify({
            jsonrpc: "2.0",
            method: "llm.request",
            params: request,
          }),
        )
      sendResult(
        socket,
        frame,
        frame.method === "llm.attach" ? { attached: true } : { ok: true },
      )
    })

    return Effect.gen(function* () {
      yield* Effect.addFinalizer(() => Effect.promise(() => peer.stop()))
      const backend = yield* SimulationConnector.backend(peer.url)
      const llm = yield* LlmController.make(backend)
      const finished = yield* Deferred.make<void>()
      yield* llm.listen({
        started: () => {
          throw new Error("started listener exploded")
        },
        finished: () =>
          Deferred.succeed(finished, undefined).pipe(Effect.asVoid),
      })
      yield* llm.serve(() =>
        LlmController.response(
          Llm.text("served", { delay: 0, chunkSize: 100 }),
        ),
      )
      yield* Deferred.await(finished).pipe(Effect.timeout("2 seconds"))
      const failure = yield* llm.settle().pipe(
        Effect.timeout("2 seconds"),
        Effect.flip,
      )
      expect(failure).toMatchObject({
        _tag: "LlmControllerError",
        operation: "listen",
      })
      expect((failure as Error).message).toContain("started listener exploded")
    })
  })

  it.live("fails settlement when a listener fails while flushing finished events", () => {
    const peer = startTransportPeer(({ request: frame, socket }) => {
      if (frame.method === "llm.attach")
        socket.send(
          JSON.stringify({
            jsonrpc: "2.0",
            method: "llm.request",
            params: request,
          }),
        )
      sendResult(
        socket,
        frame,
        frame.method === "llm.attach" ? { attached: true } : { ok: true },
      )
    })

    return Effect.gen(function* () {
      yield* Effect.addFinalizer(() => Effect.promise(() => peer.stop()))
      const backend = yield* SimulationConnector.backend(peer.url)
      const llm = yield* LlmController.make(backend)
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      yield* llm.listen({
        started: () => Effect.void,
        finished: () =>
          Effect.gen(function* () {
            yield* Deferred.succeed(entered, undefined)
            yield* Deferred.await(release)
            yield* Effect.die(new Error("finished listener exploded"))
          }),
      })
      yield* llm.queue(Llm.text("queued", { delay: 0, chunkSize: 100 }))
      yield* Deferred.await(entered).pipe(Effect.timeout("2 seconds"))
      const settling = yield* Effect.forkChild(
        llm.settle().pipe(Effect.timeout("2 seconds"), Effect.flip),
      )
      // Wait until settle has reached Done and marked itself settled while
      // the finished event is still flushing.
      yield* Effect.gen(function* () {
        while (true) {
          const error = yield* llm.take().pipe(Effect.flip)
          if (
            error instanceof LlmController.LlmControllerError &&
            error.message.includes("settled")
          )
            return
          yield* Effect.yieldNow
        }
      })
      yield* Deferred.succeed(release, undefined)
      const failure = yield* Fiber.join(settling)
      expect(failure).toMatchObject({
        _tag: "LlmControllerError",
        operation: "listen",
      })
      expect((failure as Error).message).toContain(
        "finished listener exploded",
      )
    })
  })

  it.live("lets a listener respond to another call without deadlocking", () => {
    const secondRequest = { ...request, id: "exchange-2" }
    const peer = startTransportPeer(({ request: frame, socket }) => {
      if (frame.method === "llm.attach") {
        for (const params of [request, secondRequest])
          socket.send(
            JSON.stringify({
              jsonrpc: "2.0",
              method: "llm.request",
              params,
            }),
          )
      }
      sendResult(
        socket,
        frame,
        frame.method === "llm.attach" ? { attached: true } : { ok: true },
      )
    })

    return Effect.gen(function* () {
      yield* Effect.addFinalizer(() => Effect.promise(() => peer.stop()))
      const backend = yield* SimulationConnector.backend(peer.url)
      const llm = yield* LlmController.make(backend)
      yield* llm.take("llm#2")
      yield* llm.listen({
        started: (call) =>
          call.call === "llm#1"
            ? llm
                .respond("llm#2", [
                  Llm.text("nested", { delay: 0, chunkSize: 100 }),
                ])
                .pipe(Effect.orDie)
            : Effect.void,
        finished: () => Effect.void,
      })
      yield* llm.queue(Llm.text("first", { delay: 0, chunkSize: 100 }))
      yield* llm.settle().pipe(Effect.timeout("2 seconds"))

      const chunks = peer.received
        .map(({ request: frame }) => frame)
        .filter((frame) => frame.method === "llm.chunk")
      expect(chunks).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            params: {
              id: "exchange-1",
              items: [{ type: "textDelta", text: "first" }],
            },
          }),
          expect.objectContaining({
            params: {
              id: "exchange-2",
              items: [{ type: "textDelta", text: "nested" }],
            },
          }),
        ]),
      )
    })
  })

  it.live("lets a listener send a reply to a waiting call without deadlocking", () => {
    const secondRequest = { ...request, id: "exchange-2" }
    const peer = startTransportPeer(({ request: frame, socket }) => {
      if (frame.method === "llm.attach") {
        for (const params of [request, secondRequest])
          socket.send(
            JSON.stringify({
              jsonrpc: "2.0",
              method: "llm.request",
              params,
            }),
          )
      }
      sendResult(
        socket,
        frame,
        frame.method === "llm.attach" ? { attached: true } : { ok: true },
      )
    })

    return Effect.gen(function* () {
      yield* Effect.addFinalizer(() => Effect.promise(() => peer.stop()))
      const backend = yield* SimulationConnector.backend(peer.url)
      const llm = yield* LlmController.make(backend)
      yield* llm.take("llm#2")
      const replied = yield* Deferred.make<void>()
      yield* llm.listen({
        started: () => Effect.void,
        finished: (call) =>
          call.call === "llm#1"
            ? llm
                .send(Llm.text("second", { delay: 0, chunkSize: 100 }))
                .pipe(
                  Effect.orDie,
                  Effect.tap(() =>
                    Deferred.succeed(replied, undefined).pipe(Effect.asVoid),
                  ),
                )
            : Effect.void,
      })
      yield* llm.queue(Llm.text("first", { delay: 0, chunkSize: 100 }))
      yield* Deferred.await(replied).pipe(Effect.timeout("2 seconds"))
      yield* llm.settle().pipe(Effect.timeout("2 seconds"))

      const chunks = peer.received
        .map(({ request: frame }) => frame)
        .filter((frame) => frame.method === "llm.chunk")
      expect(chunks).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            params: {
              id: "exchange-1",
              items: [{ type: "textDelta", text: "first" }],
            },
          }),
          expect.objectContaining({
            params: {
              id: "exchange-2",
              items: [{ type: "textDelta", text: "second" }],
            },
          }),
        ]),
      )
    })
  })

  it.live("marks failed settlements settled so a later backend close keeps the original error", () => {
    const peer = startTransportPeer(({ request: frame, socket }) => {
      if (frame.method === "llm.attach")
        socket.send(
          JSON.stringify({
            jsonrpc: "2.0",
            method: "llm.request",
            params: request,
          }),
        )
      sendResult(
        socket,
        frame,
        frame.method === "llm.attach" ? { attached: true } : { ok: true },
      )
    })
    let stopped = false
    const stopPeer = () => {
      if (stopped) return
      stopped = true
      peer.stop()
    }

    return Effect.gen(function* () {
      yield* Effect.addFinalizer(() => Effect.sync(stopPeer))
      const backend = yield* SimulationConnector.backend(peer.url)
      const llm = yield* LlmController.make(backend)
      yield* llm.take("llm#1")
      const first = yield* llm.settle().pipe(Effect.flip)
      expect(first).toBeInstanceOf(LlmController.LlmSettlementError)
      stopPeer()
      yield* backend.closed
      yield* Effect.yieldNow
      const second = yield* llm.settle().pipe(Effect.flip)
      expect(second).toBeInstanceOf(LlmController.LlmSettlementError)
    })
  })

})
