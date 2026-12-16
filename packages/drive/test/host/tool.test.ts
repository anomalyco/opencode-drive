import { readFile, rm } from "node:fs/promises"
import { join, resolve } from "node:path"
import { describe, expect, it } from "@effect/vitest"
import { Cause, Deferred, Effect, Exit, Fiber } from "effect"
import { OpenCodeDriver, Tool, tool } from "../../src/index.js"
import type {
  RecordedAction,
  StepHandle,
  StepRecorder,
} from "../../src/index.js"

const fakeOpenCode = [
  process.execPath,
  resolve("test", "fixtures", "fake-opencode.ts"),
]
const quietFakeOpenCode = [...fakeOpenCode, "no-llm-request"]

const lookupSpec = {
  name: "lookup",
  description: "Look up a value",
  inputSchema: {
    type: "object",
    properties: { query: { type: "string" } },
    required: ["query"],
  },
  outputSchema: {
    type: "object",
    properties: { answer: { type: "number" } },
    required: ["answer"],
  },
  options: { codemode: false },
} as const

const searchSpec = {
  name: "search",
  description: "Search values",
  inputSchema: {
    type: "object",
    properties: { query: { type: "string" } },
    required: ["query"],
  },
  options: { codemode: false },
} as const

interface PluginOptions {
  readonly endpoint: string
  readonly token: string
  readonly tools: ReadonlyArray<string>
}

interface PreparedConfig {
  readonly plugins: ReadonlyArray<{
    readonly package: string
    readonly options: PluginOptions
  }>
}

function makeRecorder() {
  const actions: RecordedAction[] = []
  const reserved: Array<{ readonly handle: StepHandle; readonly action: RecordedAction }> = []
  const completed: Array<{ readonly handle: StepHandle; readonly update: unknown }> = []
  let next = 0
  const recorder: StepRecorder = {
    register: () => Effect.void,
    unregister: () => Effect.void,
    step: (action, apply) => {
      actions.push(action)
      return apply
    },
    reserve: (action) =>
      Effect.sync(() => {
        const handle = { index: next++ }
        reserved.push({ handle, action })
        return handle
      }),
    complete: (handle, update) =>
      Effect.sync(() => {
        completed.push({ handle, update })
      }),
    settled: () => Effect.void,
    event: () => Effect.void,
  }
  return { recorder, actions, reserved, completed }
}

const readConfig = (directory: string) =>
  Effect.promise(async () => {
    const text = await readFile(
      join(directory, ".opencode", "opencode.jsonc"),
      "utf8",
    )
    return JSON.parse(text) as PreparedConfig
  })

const invokeStatic = (
  plugin: PluginOptions,
  name: string,
  body: { readonly input: unknown; readonly callID: string },
) =>
  Effect.promise(async () => {
    const response = await fetch(
      `${plugin.endpoint}/execute/${name}`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${plugin.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          input: body.input,
          context: { callID: body.callID },
        }),
      },
    )
    const text = (await response.text()).trim()
    return text.length === 0
      ? []
      : text.split("\n").map((line) => JSON.parse(line) as unknown)
  })

function waitForPendingCalls(
  calls: () => Effect.Effect<
    ReadonlyArray<{ readonly id: string; readonly input: unknown }>
  >,
  id: string,
): Effect.Effect<ReadonlyArray<{ readonly id: string; readonly input: unknown }>> {
  const attempt = (): Effect.Effect<
    ReadonlyArray<{ readonly id: string; readonly input: unknown }>
  > =>
    Effect.gen(function* () {
      const current = yield* calls()
      if (current.some((call) => call.id === id)) return current
      yield* Effect.sleep(10)
      return yield* attempt()
    })
  return attempt().pipe(
    Effect.timeoutOrElse({
      duration: 5_000,
      orElse: () =>
        Effect.die(new Error(`tool call "${id}" did not become pending`)),
    }),
  )
}

const invokeStaticWithSignal = (
  plugin: PluginOptions,
  name: string,
  body: { readonly input: unknown; readonly callID: string },
  signal: AbortSignal,
) =>
  Effect.promise(async () => {
    try {
      const response = await fetch(
        plugin.endpoint + "/execute/" + name,
        {
          method: "POST",
          headers: {
            authorization: "Bearer " + plugin.token,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            input: body.input,
            context: { callID: body.callID },
          }),
          signal,
        },
      )
      return (await response.text()).trim()
    } catch {
      return "aborted"
    }
  })

const awaitDeferred = <A>(deferred: Deferred.Deferred<A>, message: string) =>
  Deferred.await(deferred).pipe(
    Effect.timeoutOrElse({
      duration: 5_000,
      orElse: () => Effect.die(new Error(message)),
    }),
  )

const waitForCompleted = (
  rec: ReturnType<typeof makeRecorder>,
  count: number,
  message: string,
) => {
  const attempt = (): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (rec.completed.length >= count) return
      yield* Effect.sleep(10)
      return yield* attempt()
    })
  return attempt().pipe(
    Effect.timeoutOrElse({
      duration: 5_000,
      orElse: () => Effect.die(new Error(message)),
    }),
  )
}

describe("tool hosts", () => {
  it("describes static and dynamic tool hosts", () => {
    const shell = tool("shell")
    expect(shell.kind).toBe("tool")
    expect(shell.open).toBe("auto")
    expect(shell.lifecycle).toBe(false)
    expect(shell.surface).toBeUndefined()
    const lookup = tool(lookupSpec)
    expect(lookup.kind).toBe("tool")
    expect(lookup.open).toBe("auto")
    expect(lookup.lifecycle).toBe(false)
    expect(lookup.surface).toBeUndefined()
  })

  it.live("controls a static shell tool through raw acts", () =>
    Effect.gen(function* () {
      yield* OpenCodeDriver.use(
        {
          hosts: { shell: tool("shell") },
          opencode: { command: quietFakeOpenCode },
        },
        (ctx) =>
          Effect.gen(function* () {
            const config = yield* readConfig(ctx.directory)
            const plugin = config.plugins[0]!.options
            expect(config.plugins).toHaveLength(1)
            expect(plugin.tools).toEqual(["shell"])

            const request = yield* Effect.forkScoped(
              invokeStatic(plugin, "shell", {
                input: { command: "echo hi" },
                callID: "call_shell",
              }),
            )
            const pending = yield* waitForPendingCalls(
              () => ctx.hosts.shell.calls(),
              "call_shell",
            )
            expect(pending).toEqual([
              { id: "call_shell", input: { command: "echo hi" } },
            ])

            const call = yield* ctx.hosts.shell.take("call_shell")
            expect(call.id).toBe("call_shell")
            expect(call.input).toEqual({ command: "echo hi" })
            yield* ctx.act({
              host: "shell",
              op: "progress",
              args: { call: "call_shell", value: "running\n" },
            })
            yield* ctx.act({
              host: "shell",
              op: "succeed",
              args: {
                call: "call_shell",
                result: { output: "done\n", exit: 0 },
              },
            })
            expect(yield* Fiber.join(request)).toEqual([
              { type: "progress", result: { output: "running\n" } },
              {
                type: "success",
                result: { output: "done\n", exit: 0 },
              },
            ])
            expect(yield* ctx.hosts.shell.calls()).toEqual([])
            const late = yield* ctx.act({
              host: "shell",
              op: "succeed",
              args: {
                call: "call_shell",
                result: { output: "late\n", exit: 0 },
              },
            }).pipe(Effect.flip)
            expect(late).toMatchObject({
              _tag: "OpenCodeDrive.ToolControlError",
              operation: "succeed",
              reason: "already-settled",
              callID: "call_shell",
            })
          }),
      ).pipe(
        Effect.timeoutOrElse({
          duration: 10_000,
          orElse: () =>
            Effect.die(new Error("static tool host did not settle")),
        }),
      )
    }),
  )

  it.live("records handle callback progress, succeed and fail as background steps", () =>
    Effect.gen(function* () {
      const rec = makeRecorder()
      const report = yield* OpenCodeDriver.useReport(
        {
          hosts: {
            shell: tool("shell", {
              handle: ({ input, progress }) =>
                Effect.gen(function* () {
                  yield* progress(`running ${input.command}\n`)
                  if (input.command === "fail")
                    return yield* new Tool.Failure({
                      message: "boom",
                    })
                  return { output: "handled\n", exit: 0 }
                }),
            }),
          },
          recorder: rec.recorder,
          opencode: { command: quietFakeOpenCode },
        },
        (ctx) =>
          Effect.gen(function* () {
            const config = yield* readConfig(ctx.directory)
            const plugin = config.plugins[0]!.options
            expect(yield* invokeStatic(plugin, "shell", {
              input: { command: "ok" },
              callID: "call_ok",
            })).toEqual([
              { type: "progress", result: { output: "running ok\n" } },
              {
                type: "success",
                result: { output: "handled\n", exit: 0 },
              },
            ])
            expect(yield* invokeStatic(plugin, "shell", {
              input: { command: "fail" },
              callID: "call_fail",
            })).toEqual([
              { type: "progress", result: { output: "running fail\n" } },
              { type: "failure", message: "boom" },
            ])
          }),
      )
      expect(report.report.artifacts).toBeTruthy()
      expect(rec.actions.filter((action) => action.host === "shell")).toEqual([])
      expect(rec.reserved.map((entry) => entry.action)).toEqual([
        {
          host: "shell",
          op: "progress",
          args: { call: "call_ok", value: "running ok\n" },
        },
        {
          host: "shell",
          op: "succeed",
          args: {
            call: "call_ok",
            result: { output: "handled\n", exit: 0 },
          },
        },
        {
          host: "shell",
          op: "progress",
          args: { call: "call_fail", value: "running fail\n" },
        },
        {
          host: "shell",
          op: "fail",
          args: { call: "call_fail", error: "boom" },
        },
      ])
      expect(rec.completed).toHaveLength(4)
      expect(
        rec.completed.every(
          (entry) =>
            (entry.update as { readonly status?: string }).status ===
            "completed",
        ),
      ).toBe(true)
    }),
  )

  it.live("controls a dynamic tool through raw acts", () =>
    Effect.gen(function* () {
      const artifacts = yield* OpenCodeDriver.use(
        {
          keepArtifacts: true,
          hosts: { lookup: tool(lookupSpec) },
          opencode: {
            command: [...quietFakeOpenCode, "dynamic-tool"],
          },
        },
        (ctx) =>
          Effect.gen(function* () {
            const pending = yield* waitForPendingCalls(
              () => ctx.hosts.lookup.calls(),
              "call_lookup",
            )
            expect(pending).toEqual([
              { id: "call_lookup", input: { query: "meaning" } },
            ])
            const call = yield* ctx.hosts.lookup.take("call_lookup")
            expect(call).toMatchObject({
              id: "call_lookup",
              input: { query: "meaning" },
            })
            yield* ctx.act({
              host: "lookup",
              op: "progress",
              args: {
                call: "call_lookup",
                value: { phase: "searching", output: "Searching" },
              },
            })
            yield* ctx.act({
              host: "lookup",
              op: "succeed",
              args: {
                call: "call_lookup",
                result: {
                  structured: { answer: 42 },
                  content: [{ type: "text", text: "42" }],
                },
              },
            })
            expect(yield* ctx.hosts.lookup.calls()).toEqual([])
            return ctx.artifacts
          }),
      )
      yield* Effect.addFinalizer(() =>
        Effect.promise(() => rm(artifacts, { recursive: true, force: true })),
      )
      const events = (yield* Effect.promise(() =>
        readFile(join(artifacts, "tool-events.jsonl"), "utf8"),
      ))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as {
          readonly method: string
          readonly params: unknown
        })
      expect(events.map((event) => event.method)).toEqual([
        "tool.attach",
        "tool.update",
        "tool.finish",
        "tool.attach",
      ])
      expect(events[0]!.params).toMatchObject({
        tools: [{ name: "lookup" }],
      })
      expect(events[1]!.params).toEqual({
        id: "tool_1",
        sequence: 0,
        update: { phase: "searching", output: "Searching" },
      })
      expect(events[2]!.params).toEqual({
        id: "tool_1",
        output: {
          structured: { answer: 42 },
          content: [{ type: "text", text: "42" }],
        },
      })
      expect(events[3]!.params).toEqual({ tools: [] })
    }),
  )

  it.live("coordinates multiple tool hosts through one controller and one producer batch", () =>
    Effect.gen(function* () {
      let artifacts = ""
      const report = yield* OpenCodeDriver.useReport(
        {
          keepArtifacts: true,
          hosts: {
            shell: tool("shell"),
            write: tool("write"),
            lookup: tool(lookupSpec),
            search: tool(searchSpec),
          },
          opencode: {
            command: [...quietFakeOpenCode, "dynamic-tool"],
          },
        },
        (ctx) =>
          Effect.gen(function* () {
            artifacts = ctx.artifacts
            const config = yield* readConfig(ctx.directory)
            expect(config.plugins).toHaveLength(1)
            expect(config.plugins[0]!.options.tools).toEqual(["shell", "write"])

            const plugin = config.plugins[0]!.options
            const request = yield* Effect.forkScoped(
              invokeStatic(plugin, "shell", {
                input: { command: "two" },
                callID: "call_two",
              }),
            )
            yield* waitForPendingCalls(
              () => ctx.hosts.shell.calls(),
              "call_two",
            )
            const shell = yield* ctx.hosts.shell.take("call_two")
            expect(shell.input).toEqual({ command: "two" })
            yield* ctx.hosts.shell.progress("call_two", "working\n")
            yield* ctx.hosts.shell.succeed("call_two", {
              output: "ok\n",
              exit: 0,
            })
            expect(yield* Fiber.join(request)).toEqual([
              { type: "progress", result: { output: "working\n" } },
              { type: "success", result: { output: "ok\n", exit: 0 } },
            ])

            yield* waitForPendingCalls(
              () => ctx.hosts.lookup.calls(),
              "call_lookup",
            )
            const lookup = yield* ctx.hosts.lookup.take("call_lookup")
            yield* ctx.hosts.lookup.succeed(lookup.id, {
              structured: { answer: 42 },
              content: [],
            })
            return ctx.artifacts
          }),
      )
      yield* Effect.addFinalizer(() =>
        Effect.promise(() => rm(artifacts, { recursive: true, force: true })),
      )
      expect(report.report.artifacts).toBe(artifacts)
      const events = (yield* Effect.promise(() =>
        readFile(join(artifacts, "tool-events.jsonl"), "utf8"),
      ))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as {
          readonly method: string
          readonly params: unknown
        })
      const attaches = events.filter((event) => event.method === "tool.attach")
      expect(attaches).toHaveLength(2)
      expect(attaches[0]!.params).toMatchObject({
        tools: [{ name: "lookup" }, { name: "search" }],
      })
      expect(attaches[1]!.params).toEqual({ tools: [] })
    }),
  )

  it.live("observes cancellation through awaitCancelled", () =>
    Effect.gen(function* () {
      yield* OpenCodeDriver.use(
        {
          hosts: { lookup: tool(lookupSpec) },
          opencode: {
            command: [
              ...quietFakeOpenCode,
              "dynamic-tool",
              "cancel-tool",
            ],
          },
        },
        (ctx) =>
          Effect.gen(function* () {
            const call = yield* ctx.hosts.lookup.take("call_lookup")
            yield* call.awaitCancelled()
            const late = yield* ctx.act({
              host: "lookup",
              op: "succeed",
              args: {
                call: "call_lookup",
                result: { structured: {}, content: [] },
              },
            }).pipe(Effect.flip)
            expect(late).toMatchObject({
              _tag: "OpenCodeDrive.ToolLifecycleError",
              operation: "finish",
              reason: "cancelled",
              callID: "call_lookup",
            })
          }),
      ).pipe(
        Effect.timeoutOrElse({
          duration: 10_000,
          orElse: () =>
            Effect.die(new Error("tool cancellation was not observed")),
        }),
      )
    }),
  )

  it.live("fails settlement on unsettled static tool calls", () =>
    Effect.gen(function* () {
      const failure = yield* OpenCodeDriver.use(
        {
          hosts: { shell: tool("shell") },
          opencode: { command: quietFakeOpenCode },
        },
        (ctx) =>
          Effect.gen(function* () {
            const config = yield* readConfig(ctx.directory)
            const plugin = config.plugins[0]!.options
            yield* Effect.forkScoped(
              invokeStatic(plugin, "shell", {
                input: { command: "pending" },
                callID: "call_pending",
              }).pipe(Effect.ignore),
            )
            yield* waitForPendingCalls(
              () => ctx.hosts.shell.calls(),
              "call_pending",
            )
            yield* ctx.hosts.shell.take("call_pending")
            yield* ctx.act({
              host: "shell",
              op: "progress",
              args: { call: "call_pending", value: "started\n" },
            })
          }),
      ).pipe(
        Effect.timeoutOrElse({
          duration: 10_000,
          orElse: () =>
            Effect.die(new Error("unsettled tool call did not fail settlement")),
        }),
        Effect.flip,
      )
      expect(failure).toMatchObject({
        _tag: "OpenCodeDriverError",
        operation: "tools.settle",
      })
      expect((failure as { readonly message: string }).message).toContain(
        "1 static tool call(s) remain unsettled",
      )
      expect((failure as { readonly message: string }).message).toContain(
        "shell:call_pending",
      )
    }),
  )

  it.live("interrupts a static handle callback and skips settle on transport cancellation", () =>
    Effect.gen(function* () {
      const rec = makeRecorder()
      const started = yield* Deferred.make<void>()
      const interrupted = yield* Deferred.make<void>()
      const report = yield* OpenCodeDriver.useReport(
        {
          hosts: {
            shell: tool("shell", {
              handle: () =>
                Effect.gen(function* () {
                  yield* Deferred.succeed(started, undefined)
                  return yield* Effect.never
                }).pipe(
                  Effect.onInterrupt(() =>
                    Deferred.succeed(interrupted, undefined).pipe(
                      Effect.asVoid,
                    ),
                  ),
                ),
            }),
          },
          recorder: rec.recorder,
          opencode: { command: quietFakeOpenCode },
        },
        (ctx) =>
          Effect.gen(function* () {
            const config = yield* readConfig(ctx.directory)
            const plugin = config.plugins[0]!.options
            const abort = new AbortController()
            const request = yield* Effect.forkScoped(
              invokeStaticWithSignal(
                plugin,
                "shell",
                { input: { command: "hang" }, callID: "call_hang" },
                abort.signal,
              ),
            )
            yield* awaitDeferred(
              started,
              "static handle did not start",
            )
            abort.abort()
            yield* awaitDeferred(
              interrupted,
              "static handle was not interrupted on disconnect",
            )
            yield* Effect.sleep(20)
            expect(yield* Fiber.join(request)).toBe("aborted")
          }),
      )
      expect(report.report.artifacts).toBeTruthy()
      expect(
        rec.reserved.filter(
          (entry) =>
            entry.action.op === "succeed" || entry.action.op === "fail",
        ),
      ).toEqual([])
    }),
  )

  it.live("observes static cancellation through awaitCancelled", () =>
    Effect.gen(function* () {
      yield* OpenCodeDriver.use(
        {
          hosts: { shell: tool("shell") },
          opencode: { command: quietFakeOpenCode },
        },
        (ctx) =>
          Effect.gen(function* () {
            const config = yield* readConfig(ctx.directory)
            const plugin = config.plugins[0]!.options
            const abort = new AbortController()
            const request = yield* Effect.forkScoped(
              invokeStaticWithSignal(
                plugin,
                "shell",
                { input: { command: "cancel" }, callID: "call_cancel" },
                abort.signal,
              ),
            )
            yield* waitForPendingCalls(
              () => ctx.hosts.shell.calls(),
              "call_cancel",
            )
            const call = yield* ctx.hosts.shell.take("call_cancel")
            abort.abort()
            yield* call.awaitCancelled().pipe(
              Effect.timeoutOrElse({
                duration: 5_000,
                orElse: () =>
                  Effect.die(
                    new Error("static cancellation was not observed"),
                  ),
              }),
            )
            const late = yield* ctx.act({
              host: "shell",
              op: "succeed",
              args: {
                call: "call_cancel",
                result: { output: "late\n", exit: 0 },
              },
            }).pipe(Effect.flip)
            expect(late).toMatchObject({
              _tag: "OpenCodeDrive.ToolControlError",
              operation: "succeed",
              reason: "transport-interrupted",
              callID: "call_cancel",
            })
            expect(yield* Fiber.join(request)).toBe("aborted")
          }),
      ).pipe(
        Effect.timeoutOrElse({
          duration: 10_000,
          orElse: () =>
            Effect.die(new Error("static cancellation was not observed")),
        }),
      )
    }),
  )

  it.live("runs a dynamic tool handle callback", () =>
    Effect.gen(function* () {
      const rec = makeRecorder()
      let seen: { readonly id: string; readonly input: unknown } | undefined
      const report = yield* OpenCodeDriver.useReport(
        {
          hosts: {
            lookup: tool(lookupSpec, {
              handle: ({ id, input, progress }) =>
                Effect.gen(function* () {
                  seen = { id, input }
                  yield* progress({ phase: "searching", output: "Searching" })
                  return {
                    structured: { answer: 42 },
                    content: [{ type: "text", text: "42" }],
                  }
                }),
            }),
          },
          recorder: rec.recorder,
          opencode: {
            command: [...quietFakeOpenCode, "dynamic-tool"],
          },
        },
        () =>
          waitForCompleted(
            rec,
            2,
            "dynamic handle callback did not settle",
          ),
      )
      expect(report.report.artifacts).toBeTruthy()
      expect(seen).toEqual({
        id: "call_lookup",
        input: { query: "meaning" },
      })
      expect(rec.reserved.map((entry) => entry.action)).toEqual([
        {
          host: "lookup",
          op: "progress",
          args: {
            call: "call_lookup",
            value: { phase: "searching", output: "Searching" },
          },
        },
        {
          host: "lookup",
          op: "succeed",
          args: {
            call: "call_lookup",
            result: {
              structured: { answer: 42 },
              content: [{ type: "text", text: "42" }],
            },
          },
        },
      ])
      expect(
        rec.completed.every(
          (entry) =>
            (entry.update as { readonly status?: string }).status ===
            "completed",
        ),
      ).toBe(true)
    }),
  )

  it.live("interrupts a dynamic handle callback and skips settle on cancellation", () =>
    Effect.gen(function* () {
      const rec = makeRecorder()
      const started = yield* Deferred.make<void>()
      const interrupted = yield* Deferred.make<void>()
      yield* OpenCodeDriver.use(
        {
          hosts: {
            lookup: tool(lookupSpec, {
              handle: () =>
                Effect.gen(function* () {
                  yield* Deferred.succeed(started, undefined)
                  return yield* Effect.never
                }).pipe(
                  Effect.onInterrupt(() =>
                    Deferred.succeed(interrupted, undefined).pipe(
                      Effect.asVoid,
                    ),
                  ),
                ),
            }),
          },
          recorder: rec.recorder,
          opencode: {
            command: [
              ...quietFakeOpenCode,
              "dynamic-tool",
              "cancel-tool",
              "cancel-tool-delayed",
            ],
          },
        },
        () =>
          Effect.gen(function* () {
            yield* awaitDeferred(started, "dynamic handle did not start")
            yield* awaitDeferred(
              interrupted,
              "dynamic handle was not interrupted on cancellation",
            )
            yield* Effect.sleep(20)
          }),
      )
      expect(
        rec.reserved.filter(
          (entry) =>
            entry.action.op === "succeed" || entry.action.op === "fail",
        ),
      ).toEqual([])
    }),
  )

  it.live("appends the tool plugin after user setup", () =>
    Effect.gen(function* () {
      yield* OpenCodeDriver.use(
        {
          hosts: { shell: tool("shell") },
          setup: ({ config }) =>
            Effect.sync(() => {
              config.plugins = ["user-plugin"]
            }),
          opencode: { command: quietFakeOpenCode },
        },
        (ctx) =>
          Effect.gen(function* () {
            const text = yield* Effect.promise(() =>
              readFile(
                join(ctx.directory, ".opencode", "opencode.jsonc"),
                "utf8",
              ),
            )
            const config = JSON.parse(text) as {
              plugins: ReadonlyArray<
                string | { readonly options: PluginOptions }
              >
            }
            expect(config.plugins).toHaveLength(2)
            expect(config.plugins[0]).toBe("user-plugin")
            const plugin = config.plugins[1] as {
              readonly options: PluginOptions
            }
            expect(plugin.options.tools).toEqual(["shell"])
          }),
      )
    }),
  )

  it.live("settles when a detached background shell is still running", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>()
      let interrupted = false
      const report = yield* OpenCodeDriver.useReport(
        {
          hosts: {
            shell: tool("shell", {
              handle: () =>
                Effect.gen(function* () {
                  yield* Deferred.succeed(started, undefined)
                  return yield* Effect.never
                }).pipe(
                  Effect.onInterrupt(() =>
                    Effect.sync(() => {
                      interrupted = true
                    }),
                  ),
                ),
            }),
          },
          opencode: { command: quietFakeOpenCode },
        },
        (ctx) =>
          Effect.gen(function* () {
            const config = yield* readConfig(ctx.directory)
            const plugin = config.plugins[0]!.options
            expect(yield* invokeStatic(plugin, "shell", {
              input: { command: "sleep 100", background: true },
              callID: "call_background",
            })).toEqual([
              {
                type: "success",
                result: {
                  output: "The command was moved to the background.",
                  shellID: "call_background",
                  status: "running",
                },
              },
            ])
            yield* awaitDeferred(
              started,
              "background shell handle did not start",
            )
          }),
      )
      expect(report.report.artifacts).toBeTruthy()
      expect(interrupted).toBe(true)
    }).pipe(
      Effect.timeoutOrElse({
        duration: 10_000,
        orElse: () =>
          Effect.die(new Error("background shell settlement timed out")),
      }),
    ),
  )

  it.live("runs tool settlement when base settlement fails", () =>
    Effect.gen(function* () {
      const result = yield* Effect.exit(
        OpenCodeDriver.useReport(
          {
            hosts: { shell: tool("shell") },
            opencode: { command: fakeOpenCode },
          },
          (ctx) =>
            Effect.gen(function* () {
              const config = yield* readConfig(ctx.directory)
              const plugin = config.plugins[0]!.options
              yield* Effect.forkScoped(
                invokeStatic(plugin, "shell", {
                  input: { command: "pending" },
                  callID: "call_pending",
                }).pipe(Effect.ignore),
              )
              yield* waitForPendingCalls(
                () => ctx.hosts.shell.calls(),
                "call_pending",
              )
              yield* ctx.hosts.shell.take("call_pending")
            }),
        ),
      )
      if (Exit.isSuccess(result))
        return yield* Effect.die(
          new Error("settlement unexpectedly succeeded"),
        )
      const failures = result.cause.reasons
        .filter(Cause.isFailReason)
        .map((reason) => reason.error)
      expect(failures).toContainEqual(
        expect.objectContaining({
          _tag: "OpenCodeDriverError",
          operation: "tools.settle",
        }),
      )
      expect(failures).toContainEqual(
        expect.objectContaining({
          _tag: "LlmSettlementError",
        }),
      )
    }),
  )
})
