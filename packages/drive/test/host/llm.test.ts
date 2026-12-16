import { resolve } from "node:path"
import { describe, expect, it } from "@effect/vitest"
import { Deferred, Effect, Option, Stream } from "effect"
import * as LlmController from "../../src/driver/llm-controller.js"
import { Llm, OpenCodeDriver, llm } from "../../src/index.js"
import type {
  HostContext,
  RecordedAction,
  StepRecorder,
} from "../../src/index.js"
import * as SimulationConnector from "../../src/simulation/connector.js"
import { sendError, sendResult, startTransportPeer } from "../simulation/transport-peer.js"

const fakeOpenCode = [
  process.execPath,
  resolve("test", "fixtures", "fake-opencode.ts"),
]

type Completion = {
  readonly index: number
  readonly update: {
    readonly args?: unknown
    readonly status?: string
    readonly error?: unknown
  }
}

function makeRecorder() {
  const steps: RecordedAction[] = []
  const reserved: RecordedAction[] = []
  const completed: Completion[] = []
  const events: Array<{ readonly host: string; readonly name: string; readonly data?: unknown }> = []
  const registered: Array<{
    readonly hostId: string
    readonly host: {
      readonly kind: string
      readonly surface?: "terminal" | "image"
      readonly meta?: unknown
    }
  }> = []
  const order: string[] = []
  let next = 0
  const recorder: StepRecorder = {
    register: (hostId, host) =>
      Effect.sync(() => {
        registered.push({ hostId, host })
      }),
    unregister: () => Effect.void,
    step: (action, apply) => {
      steps.push(action)
      order.push(`step:${action.host}:${action.op}`)
      return apply
    },
    reserve: (action) =>
      Effect.sync(() => {
        const index = next++
        reserved.push(action)
        order.push(`reserve:${action.host}:${action.op}`)
        return { index }
      }),
    complete: (handle, update) =>
      Effect.sync(() => {
        completed.push({ index: handle.index, update })
        order.push(`complete:${handle.index}`)
      }),
    settled: () => Effect.void,
    event: (event) =>
      Effect.sync(() => {
        events.push(event)
      }),
  }
  return { recorder, steps, reserved, completed, events, registered, order }
}

const hostContext = (
  controller: LlmController.Controller,
  recorder: StepRecorder,
): HostContext => ({
  hostId: "llm",
  instance: {} as never,
  directory: "/tmp/opencode-drive-llm-host",
  compatibility: "preferred",
  llm: controller,
  recorder,
})

const peerRequest = {
  id: "exchange-1",
  url: "https://api.openai.com/v1/responses",
  body: { model: "test-model" },
}

describe("llm host", () => {
  it.live("records a queued answer as a reserved and completed step with synthetic finish", () =>
    Effect.gen(function* () {
      const rec = makeRecorder()
      const result = yield* OpenCodeDriver.useReport(
        {
          hosts: { llm: llm() },
          recorder: rec.recorder,
          opencode: { command: fakeOpenCode },
        },
        (ctx) =>
          Effect.gen(function* () {
            const call = yield* ctx.hosts.llm.take()
            expect(call.call).toBe("llm#1")
            yield* ctx.hosts.llm.queue(Llm.text("hello", { delay: 0, chunkSize: 100 }))
          }),
      )

      expect(result.value).toBeUndefined()
      expect(rec.steps).toEqual([])
      expect(rec.reserved).toEqual([
        { host: "llm", op: "respond", args: { call: "llm#1" } },
      ])
      expect(rec.completed).toEqual([
        {
          index: 0,
          update: {
            args: {
              call: "llm#1",
              outputs: [
                Llm.text("hello", { delay: 0, chunkSize: 100 }),
                Llm.finish("stop"),
              ],
            },
            status: "completed",
          },
        },
      ])
      expect(rec.order).toEqual(["reserve:llm:respond", "complete:0"])
      expect(rec.registered).toContainEqual({
        hostId: "llm",
        host: { kind: "service" },
      })
    }),
  )

  it.live("records a raw respond by call id once without a foreground step", () =>
    Effect.gen(function* () {
      const rec = makeRecorder()
      yield* OpenCodeDriver.useReport(
        {
          hosts: { llm: llm() },
          recorder: rec.recorder,
          opencode: { command: fakeOpenCode },
        },
        (ctx) =>
          Effect.gen(function* () {
            const call = yield* ctx.hosts.llm.take("llm#1")
            yield* ctx.act({
              host: "llm",
              op: "respond",
              args: {
                call: call.call,
                outputs: [Llm.text("direct", { delay: 0, chunkSize: 100 })],
              },
            })
          }),
      )

      expect(rec.steps).toEqual([])
      expect(rec.reserved).toEqual([
        { host: "llm", op: "respond", args: { call: "llm#1" } },
      ])
      expect(rec.completed).toHaveLength(1)
      expect(rec.completed[0]).toEqual({
        index: 0,
        update: {
          args: {
            call: "llm#1",
            outputs: [
              Llm.text("direct", { delay: 0, chunkSize: 100 }),
              Llm.finish("stop"),
            ],
          },
          status: "completed",
        },
      })
    }),
  )

  it.live("take waits for a request that has not arrived yet", () =>
    Effect.gen(function* () {
      const rec = makeRecorder()
      yield* OpenCodeDriver.useReport(
        {
          hosts: { llm: llm() },
          recorder: rec.recorder,
          opencode: { command: [...fakeOpenCode, "keep", "150"] },
        },
        (ctx) =>
          Effect.gen(function* () {
            const early = yield* ctx.hosts.llm.take().pipe(Effect.timeoutOption(20))
            expect(Option.isNone(early)).toBe(true)
            const call = yield* ctx.hosts.llm.take()
            expect(call).toMatchObject({ call: "llm#1", requestId: "ex_mock" })
            yield* ctx.act({
              host: "llm",
              op: "respond",
              args: { call: call.call, outputs: [Llm.text("late", { delay: 0, chunkSize: 100 })] },
            })
          }),
      )

      expect(rec.completed).toHaveLength(1)
      expect(rec.completed[0]?.update.status).toBe("completed")
    }),
  )

  it.live("records a served answer", () =>
    Effect.gen(function* () {
      const rec = makeRecorder()
      yield* OpenCodeDriver.useReport(
        {
          hosts: { llm: llm() },
          recorder: rec.recorder,
          opencode: { command: fakeOpenCode },
        },
        (ctx) =>
          ctx.hosts.llm.serve((_request, index) =>
            Stream.make(Llm.text(`served ${index}`, { delay: 0, chunkSize: 100 })),
          ),
      )

      expect(rec.reserved).toEqual([
        { host: "llm", op: "respond", args: { call: "llm#1" } },
      ])
      expect(rec.completed).toEqual([
        {
          index: 0,
          update: {
            args: {
              call: "llm#1",
              outputs: [
                Llm.text("served 0", { delay: 0, chunkSize: 100 }),
                Llm.finish("stop"),
              ],
            },
            status: "completed",
          },
        },
      ])
    }),
  )

  it.live("logs title requests as events on the llm host", () =>
    Effect.gen(function* () {
      const rec = makeRecorder()
      yield* OpenCodeDriver.useReport(
        {
          hosts: { llm: llm() },
          recorder: rec.recorder,
          opencode: { command: [...fakeOpenCode, "keep", "100", "title-requests"] },
        },
        (ctx) =>
          Effect.gen(function* () {
            yield* ctx.hosts.llm.title(() => Effect.succeed("Custom title"))
            yield* ctx.hosts.llm.queue(Llm.text("ok", { delay: 0, chunkSize: 100 }))
          }),
      )

      expect(rec.events).toContainEqual({
        host: "llm",
        name: "title",
        data: { requestId: "ex_title", title: "Custom title" },
      })
      expect(rec.completed).toHaveLength(1)
    }),
  )

  it.live("logs default title requests as events on the llm host", () =>
    Effect.gen(function* () {
      const rec = makeRecorder()
      yield* OpenCodeDriver.useReport(
        {
          hosts: { llm: llm() },
          recorder: rec.recorder,
          opencode: { command: [...fakeOpenCode, "keep", "100", "title-requests"] },
        },
        (ctx) => ctx.hosts.llm.queue(Llm.text("ok", { delay: 0, chunkSize: 100 })),
      )

      expect(rec.events).toContainEqual({
        host: "llm",
        name: "title",
        data: { requestId: "ex_title", title: "OpenCode Drive" },
      })
      expect(rec.completed).toHaveLength(1)
    }),
  )

  it.live("applies host controller options to the run's controller", () =>
    Effect.gen(function* () {
      const failure = yield* OpenCodeDriver.use(
        {
          hosts: { llm: llm({ settlementTimeout: 25 }) },
          opencode: { command: [...fakeOpenCode, "no-llm-request"] },
        },
        (ctx) => ctx.hosts.llm.queue(Llm.text("unused")),
      ).pipe(Effect.timeout("2 seconds"), Effect.flip)

      expect(failure).toMatchObject({ _tag: "LlmSettlementError" })
      expect(failure.message).toContain("timed out with 1 unused LLM response(s)")
    }),
  )

  it.live("rejects more than one llm() host per run", () =>
    Effect.gen(function* () {
      const failure = yield* OpenCodeDriver.use(
        {
          hosts: { first: llm(), second: llm() },
          opencode: { command: fakeOpenCode },
        },
        () => Effect.void,
      ).pipe(Effect.flip)

      expect(failure).toMatchObject({
        _tag: "OpenCodeDriverError",
        operation: "hosts",
      })
      expect(failure.message).toContain("only one llm() host")
    }),
  )

  it.live("propagates interrupted answer status to the recorder", () =>
    Effect.gen(function* () {
      const rec = makeRecorder()
      const peer = startTransportPeer(({ request: frame, socket }) => {
        if (frame.method === "llm.attach") {
          socket.send(
            JSON.stringify({
              jsonrpc: "2.0",
              method: "llm.request",
              params: peerRequest,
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
      yield* Effect.addFinalizer(() => Effect.promise(() => peer.stop()))

      const backend = yield* SimulationConnector.backend(peer.url)
      const controller = yield* LlmController.make(backend)
      const host = llm()
      const instance = yield* Effect.scoped(
        host.start(hostContext(controller, rec.recorder)),
      )
      const queries = host.queries(instance, { settled: () => Effect.void })
      yield* queries.queue(Llm.text("cancelled", { delay: 0, chunkSize: 100 }))
      yield* controller.settle()

      expect(rec.reserved).toEqual([
        { host: "llm", op: "respond", args: { call: "llm#1" } },
      ])
      expect(rec.completed).toEqual([
        {
          index: 0,
          update: { args: { call: "llm#1", outputs: [] }, status: "interrupted" },
        },
      ])
    }),
  )

  it.live("propagates abandoned answer status to the recorder", () =>
    Effect.gen(function* () {
      const rec = makeRecorder()
      const peer = startTransportPeer(({ request: frame, socket }) => {
        if (frame.method === "llm.attach") {
          socket.send(
            JSON.stringify({
              jsonrpc: "2.0",
              method: "llm.request",
              params: peerRequest,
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
        void peer.stop()
      }
      yield* Effect.addFinalizer(() => Effect.sync(stopPeer))

      const backend = yield* SimulationConnector.backend(peer.url)
      const controller = yield* LlmController.make()
      const attachment = yield* controller.attach(backend)
      const host = llm()
      const instance = yield* Effect.scoped(
        host.start(hostContext(controller, rec.recorder)),
      )
      const queries = host.queries(instance, { settled: () => Effect.void })
      const afterFirst = yield* Deferred.make<void>()
      const gate = yield* Deferred.make<void>()
      yield* queries.serve(() =>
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
      yield* controller.settle()

      expect(rec.completed).toEqual([
        {
          index: 0,
          update: {
            args: {
              call: "llm#1",
              outputs: [Llm.text("first", { delay: 0, chunkSize: 100 })],
            },
            status: "abandoned",
          },
        },
      ])
    }),
  )
})
