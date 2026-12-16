import { expect, it } from "@effect/vitest"
import { Deferred, Effect, Schema } from "effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Scope from "effect/Scope"
import * as ToolController from "../../src/tool/controller.js"
import plugin from "../../src/tool/plugin/index.js"
import type { OpenCodeConfig } from "../../src/project.js"
import { makeTransport } from "./transport.js"

interface RegisteredTool {
  readonly name: string
  readonly execute: (
    input: unknown,
    context: {
      readonly sessionID: string
      readonly id: string
      readonly progress?: (update: Readonly<Record<string, unknown>>) => Effect.Effect<void>
    },
  ) => Effect.Effect<{
    readonly metadata?: Readonly<Record<string, unknown>>
    readonly content: ReadonlyArray<{ readonly type: string; readonly text: string }>
  }, unknown>
}

it.effect("does not inject a plugin without handlers", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const controller = yield* ToolController.make()
      const config: OpenCodeConfig = {}
      controller.configure(config)
      expect(ToolController.composeSetup(controller, undefined)).toBeUndefined()
      expect(config).toEqual({})
    }),
  ),
)

it.effect("controls parallel calls independently by tool call ID", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const controller = yield* ToolController.make(["shell"])
      const config: OpenCodeConfig = {}
      controller.configure(config)
      const injected = (config.plugins as Array<{
        options: { endpoint: string; token: string }
      }>)[0]!
      const shells = yield* controller.controls.control("shell")
      const invoke = (id: string, command: string) =>
        Effect.promise(async () => {
          const response = await fetch(`${injected.options.endpoint}/execute/shell`, {
            method: "POST",
            headers: {
              authorization: `Bearer ${injected.options.token}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ input: { command }, context: { callID: id } }),
          })
          return (await response.text()).trim().split("\n").map((line) => JSON.parse(line))
        })

      const buildResponse = yield* invoke("call_build", "bun run build").pipe(Effect.forkScoped)
      const testResponse = yield* invoke("call_test", "bun run test").pipe(Effect.forkScoped)
      const test = yield* shells.take("call_test")
      const build = yield* shells.take("call_build")

      expect(test).toMatchObject({ id: "call_test", input: { command: "bun run test" } })
      expect(build).toMatchObject({ id: "call_build", input: { command: "bun run build" } })
      expect([build.index, test.index].sort((left, right) => left - right)).toEqual([0, 1])
      expect(yield* shells.take("call_test").pipe(Effect.flip)).toMatchObject({
        _tag: "OpenCodeDrive.ToolControlError",
        message: "shell tool call already claimed: call_test",
      })

      yield* test.progress("testing\n")
      yield* build.progress("building\n")
      yield* test.succeed({ output: "tests passed\n", exit: 0 })
      yield* build.fail("build failed")

      expect(yield* Fiber.join(testResponse)).toEqual([
        { type: "progress", result: { output: "testing\n" } },
        { type: "success", result: { output: "tests passed\n", exit: 0 } },
      ])
      expect(yield* Fiber.join(buildResponse)).toEqual([
        { type: "progress", result: { output: "building\n" } },
        { type: "failure", message: "build failed" },
      ])
      expect(yield* test.fail("late failure").pipe(Effect.flip)).toMatchObject({
        _tag: "OpenCodeDrive.ToolControlError",
        operation: "fail",
        reason: "already-settled",
        message: "shell tool call call_test is settled",
      })
      expect(yield* test.progress("late progress\n").pipe(Effect.flip)).toMatchObject({
        _tag: "OpenCodeDrive.ToolControlError",
        operation: "progress",
        reason: "already-settled",
      })
      const repeatedResponse = yield* invoke("call_test", "bun run test again").pipe(Effect.forkScoped)
      const repeated = yield* shells.take("call_test")
      expect(repeated).toMatchObject({ id: "call_test", input: { command: "bun run test again" } })
      yield* repeated.succeed({ output: "tests passed again\n", exit: 0 })
      expect(yield* Fiber.join(repeatedResponse)).toEqual([
        { type: "success", result: { output: "tests passed again\n", exit: 0 } },
      ])
    }),
  ),
)

it.effect("retains call ID ownership while rejecting concurrent duplicates", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const controller = yield* ToolController.make(["shell"])
      const config: OpenCodeConfig = {}
      controller.configure(config)
      const injected = (config.plugins as Array<{
        options: { endpoint: string; token: string }
      }>)[0]!
      const shells = yield* controller.controls.control("shell")
      const invoke = (command: string) =>
        Effect.promise(async () => {
          const response = await fetch(`${injected.options.endpoint}/execute/shell`, {
            method: "POST",
            headers: {
              authorization: `Bearer ${injected.options.token}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({
              input: { command },
              context: { callID: "call_same" },
            }),
          })
          return (await response.text()).trim().split("\n").map((line) => JSON.parse(line))
        })

      const firstResponse = yield* invoke("first").pipe(Effect.forkScoped)
      const first = yield* shells.take("call_same")
      expect(yield* invoke("second")).toEqual([
        { type: "failure", message: "duplicate shell tool call ID: call_same" },
      ])
      expect(yield* shells.take("call_same").pipe(Effect.flip)).toMatchObject({
        reason: "already-claimed",
        callID: "call_same",
      })
      expect(yield* invoke("third")).toEqual([
        { type: "failure", message: "duplicate shell tool call ID: call_same" },
      ])

      yield* first.succeed({ output: "first complete\n", exit: 0 })
      yield* Fiber.join(firstResponse)
      const reusedResponse = yield* invoke("reused").pipe(Effect.forkScoped)
      const reused = yield* shells.take("call_same")
      expect(reused.input.command).toBe("reused")
      yield* reused.succeed({ output: "reused complete\n", exit: 0 })
      yield* Fiber.join(reusedResponse)
    }),
  ),
)

it.effect("gives an exact call ID waiter precedence over a generic waiter", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const controller = yield* ToolController.make(["shell"])
      const config: OpenCodeConfig = {}
      controller.configure(config)
      const injected = (config.plugins as Array<{
        options: { endpoint: string; token: string }
      }>)[0]!
      const shells = yield* controller.controls.control("shell")
      const generic = yield* shells.take().pipe(Effect.forkScoped)
      const exact = yield* shells.take("call_b").pipe(Effect.forkScoped)
      const invoke = (id: string) =>
        Effect.promise(async () => {
          const response = await fetch(`${injected.options.endpoint}/execute/shell`, {
            method: "POST",
            headers: {
              authorization: `Bearer ${injected.options.token}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ input: { command: id }, context: { callID: id } }),
          })
          return (await response.text()).trim().split("\n").map((line) => JSON.parse(line))
        })
      const responseB = yield* invoke("call_b").pipe(Effect.forkScoped)
      const responseA = yield* invoke("call_a").pipe(Effect.forkScoped)

      const callB = yield* Fiber.join(exact)
      const callA = yield* Fiber.join(generic)
      expect(callB.id).toBe("call_b")
      expect(callA.id).toBe("call_a")
      yield* callB.succeed({ output: "b\n" })
      yield* callA.succeed({ output: "a\n" })
      yield* Fiber.join(responseB)
      yield* Fiber.join(responseA)
    }),
  ),
)

it.effect("accepts exactly one concurrent terminal operation", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const controller = yield* ToolController.make(["shell"])
      const config: OpenCodeConfig = {}
      controller.configure(config)
      const injected = (config.plugins as Array<{
        options: { endpoint: string; token: string }
      }>)[0]!
      const shells = yield* controller.controls.control("shell")
      const response = yield* Effect.promise(async () => {
        const request = fetch(`${injected.options.endpoint}/execute/shell`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${injected.options.token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ input: { command: "race" }, context: { callID: "call_race" } }),
        }).then((response) => response.text())
        return { request }
      })
      const call = yield* shells.take("call_race")
      const start = yield* Deferred.make<void>()
      const attempts = yield* Effect.all([
        Deferred.await(start).pipe(
          Effect.andThen(call.succeed({ output: "won\n" })),
          Effect.exit,
        ),
        Deferred.await(start).pipe(
          Effect.andThen(call.fail("lost")),
          Effect.exit,
        ),
      ], { concurrency: "unbounded" }).pipe(
        Effect.forkChild,
      )
      yield* Deferred.succeed(start, undefined)
      const exits = yield* Fiber.join(attempts)
      expect(exits.filter(Exit.isSuccess)).toHaveLength(1)
      expect(exits.filter(Exit.isFailure)).toHaveLength(1)
      const events = (yield* Effect.promise(() => response.request)).trim().split("\n").map((line) => JSON.parse(line))
      expect(events).toHaveLength(1)
      expect(["success", "failure"]).toContain(events[0]?.type)
    }),
  ),
)

it.effect("releases an interrupted waiter and reports transport interruption", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const controller = yield* ToolController.make(["shell"])
      const config: OpenCodeConfig = {}
      controller.configure(config)
      const injected = (config.plugins as Array<{
        options: { endpoint: string; token: string }
      }>)[0]!
      const shells = yield* controller.controls.control("shell")
      const abandoned = yield* shells.take("call_wait").pipe(Effect.forkScoped)
      yield* Fiber.interrupt(abandoned)

      const request = new AbortController()
      const response = fetch(`${injected.options.endpoint}/execute/shell`, {
        method: "POST",
        signal: request.signal,
        headers: {
          authorization: `Bearer ${injected.options.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          input: { command: "wait" },
          context: { callID: "call_wait" },
        }),
      }).catch(() => undefined)
      const call = yield* shells.take("call_wait")
      request.abort()
      yield* call.awaitInterrupted()
      yield* Effect.promise(() => response)

      expect(yield* call.succeed({ output: "late\n" }).pipe(Effect.flip)).toMatchObject({
        _tag: "OpenCodeDrive.ToolControlError",
        message: "shell tool call call_wait is interrupted",
      })
    }),
  ),
)

it.effect("closes blocked runtime controls with the controller scope", () =>
  Effect.gen(function* () {
    const scope = yield* Scope.make()
    const controller = yield* ToolController.make(["shell"]).pipe(Scope.provide(scope))
    const shells = yield* controller.controls.control("shell")
    const waiting = yield* shells.take("call_never").pipe(Effect.forkChild)

    yield* Scope.close(scope, Exit.void)

    expect(yield* Fiber.join(waiting).pipe(Effect.flip)).toMatchObject({
      _tag: "OpenCodeDrive.ToolControlError",
      operation: "take",
      reason: "controller-closed",
      name: "shell",
    })
    expect(yield* controller.controls.control("shell").pipe(Effect.flip)).toMatchObject({
      _tag: "OpenCodeDrive.ToolControlError",
      operation: "control",
      reason: "controller-closed",
      name: "shell",
    })
  }),
)

it.effect("interrupts claimed calls when the controller scope closes", () =>
  Effect.gen(function* () {
    const scope = yield* Scope.make()
    const controller = yield* ToolController.make(["shell"]).pipe(Scope.provide(scope))
    const config: OpenCodeConfig = {}
    controller.configure(config)
    const injected = (config.plugins as Array<{
      options: { endpoint: string; token: string }
    }>)[0]!
    const shells = yield* controller.controls.control("shell")
    const response = fetch(`${injected.options.endpoint}/execute/shell`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${injected.options.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        input: { command: "wait" },
        context: { callID: "call_shutdown" },
      }),
    }).catch(() => undefined)
    const call = yield* shells.take("call_shutdown")
    const interrupted = yield* call.awaitInterrupted().pipe(Effect.forkChild)

    yield* Scope.close(scope, Exit.void)
    yield* Fiber.join(interrupted)
    yield* Effect.promise(() => response)

    expect(yield* call.succeed({ output: "late\n" }).pipe(Effect.flip)).toMatchObject({
      _tag: "OpenCodeDrive.ToolControlError",
      operation: "succeed",
      reason: "controller-closed",
      name: "shell",
      callID: "call_shutdown",
    })
  }),
)

it.effect("controls a background shell after its launch response", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const controller = yield* ToolController.make(["shell"])
      const config: OpenCodeConfig = {}
      controller.configure(config)
      const injected = (config.plugins as Array<{
        options: { endpoint: string; token: string }
      }>)[0]!
      const headers = {
        authorization: `Bearer ${injected.options.token}`,
        "content-type": "application/json",
      }
      const shells = yield* controller.controls.control("shell")
      const started = yield* Effect.promise(async () => {
        const response = await fetch(`${injected.options.endpoint}/execute/shell`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            input: { command: "compile", background: true },
            context: { callID: "call_controlled_background" },
          }),
        })
        return (await response.text()).trim().split("\n").map((line) => JSON.parse(line))
      })
      expect(started).toEqual([
        {
          type: "success",
          result: {
            output: "The command was moved to the background.",
            shellID: "call_controlled_background",
            status: "running",
          },
        },
      ])
      expect(controller.pending()).toEqual([])

      const shell = yield* shells.take("call_controlled_background")
      expect(controller.pending()).toEqual([])
      yield* shell.progress("compiling\n")
      const completion = fetch(
        `${injected.options.endpoint}/background/call_controlled_background`,
        { headers },
      ).then((response) => response.json())
      yield* shell.succeed({ output: "compile complete\n", exit: 0 })
      expect(yield* Effect.promise(() => completion)).toEqual({
        shellID: "call_controlled_background",
        command: "compile",
        state: "completed",
        output: "compile complete\n",
      })
    }),
  ),
)

it.live("reports plugin interruption after receiving tool progress", () =>
  Effect.gen(function* () {
    const controller = yield* ToolController.make(["shell"])
    const config: OpenCodeConfig = {}
    controller.configure(config)
    const injected = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ options: Schema.Unknown })))(config.plugins)[0]
    const registered: RegisteredTool[] = []
    yield* plugin.effect({
      options: injected?.options,
      tool: {
        transform: (register: (tools: { add: (tool: RegisteredTool) => void }) => void) =>
          Effect.sync(() => register({ add: (tool) => registered.push(tool) })),
      },
    })
    const shell = registered.find((tool) => tool.name === "shell")
    if (shell === undefined) return yield* Effect.die(new Error("shell tool was not registered"))
    const received = yield* Deferred.make<void>()
    const updates: Readonly<Record<string, unknown>>[] = []
    const execution = yield* shell.execute(
      { command: "hold after progress" },
      {
        sessionID: "ses_interrupt_progress",
        id: "call_interrupt_progress",
        progress: (update) => Effect.sync(() => { updates.push(update) }).pipe(
          Effect.andThen(Deferred.succeed(received, undefined)),
          Effect.asVoid,
        ),
      },
    ).pipe(Effect.forkScoped)
    const shells = yield* controller.controls.control("shell")
    const held = yield* shells.take("call_interrupt_progress")
    yield* held.progress("running\n")
    yield* Deferred.await(received)
    yield* Fiber.interrupt(execution).pipe(
      Effect.andThen(held.awaitInterrupted()),
      Effect.timeout("1 second"),
    )
    expect(updates).toEqual([{ output: "running\n" }])
    expect(yield* held.succeed({ output: "late" }).pipe(Effect.flip)).toMatchObject({
      reason: "transport-interrupted",
    })
    expect(yield* held.progress("late").pipe(Effect.flip)).toMatchObject({
      reason: "transport-interrupted",
    })
    expect(yield* held.fail("late").pipe(Effect.flip)).toMatchObject({
      reason: "transport-interrupted",
    })
  }),
)

it.live("fails a plugin execution and notifies its held call when the streaming socket is dropped", () =>
  Effect.gen(function* () {
    const { options, proxy, shells } = yield* makeTransport()
    const registered: RegisteredTool[] = []
    yield* plugin.effect({
      options,
      tool: {
        transform: (register: (tools: { add: (tool: RegisteredTool) => void }) => void) =>
          Effect.sync(() => register({ add: (tool) => registered.push(tool) })),
      },
    })
    const shell = registered.find((tool) => tool.name === "shell")
    if (shell === undefined) return yield* Effect.die(new Error("shell tool was not registered"))
    const received = yield* Deferred.make<void>()
    const updates: Readonly<Record<string, unknown>>[] = []
    const execution = yield* shell.execute(
      { command: "drop after progress" },
      {
        sessionID: "ses_transport_drop",
        id: "call_transport_drop",
        progress: (update) => Effect.sync(() => { updates.push(update) }).pipe(
          Effect.andThen(Deferred.succeed(received, undefined)),
          Effect.asVoid,
        ),
      },
    ).pipe(Effect.flip, Effect.forkScoped)
    const held = yield* shells.take("call_transport_drop")
    yield* held.progress("running\n")
    yield* Deferred.await(received)
    expect(proxy.killConnections()).toBe(1)
    yield* held.awaitInterrupted().pipe(Effect.timeout("1 second"))
    expect(yield* Fiber.join(execution).pipe(Effect.timeout("1 second"))).toMatchObject({
      _tag: "Tool.Error",
    })
    expect(updates).toEqual([{ output: "running\n" }])
    expect(yield* held.succeed({ output: "late" }).pipe(Effect.flip)).toMatchObject({
      reason: "transport-interrupted",
    })
    expect(proxy.connections()).toBe(0)
  }),
)
