import { describe, expectTypeOf, it } from "@effect/vitest"
import { Effect } from "effect"
import { OpenCodeDriver, tool } from "../../src/index.js"
import type {
  DynamicToolError,
  DynamicToolHost,
  DynamicToolInput,
  HostsContext,
  StaticToolError,
  StaticToolHost,
  ToolCall,
  ToolCallSummary,
} from "../../src/index.js"
import type { ShellInput } from "../../src/tool/index.js"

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

const hosts = {
  shell: tool("shell"),
  lookup: tool(lookupSpec),
}

type Ctx = HostsContext<typeof hosts>

describe("tool host types", () => {
  it("keeps static tool hosts literal and typed per adapter", () => {
    const shell = tool("shell")
    expectTypeOf(shell).toExtend<StaticToolHost<"shell">>()
    expectTypeOf(shell.kind).toEqualTypeOf<"tool">()
    expectTypeOf(shell.open).toEqualTypeOf<"auto">()
    expectTypeOf(shell.lifecycle).toEqualTypeOf<false>()
    expectTypeOf(shell.surface).toEqualTypeOf<"terminal" | "image" | undefined>()

    const lookup = tool(lookupSpec)
    expectTypeOf(lookup).toExtend<DynamicToolHost>()
    expectTypeOf(lookup.kind).toEqualTypeOf<"tool">()
    expectTypeOf(lookup.open).toEqualTypeOf<"auto">()
    expectTypeOf(lookup.lifecycle).toEqualTypeOf<false>()

    const check = (ctx: Ctx) => {
      expectTypeOf(ctx.act).toBeFunction()
      expectTypeOf(
        ctx.act({
          host: "shell",
          op: "succeed",
          args: { call: "c", result: { output: "ok", exit: 0 } },
        }),
      ).toExtend<Effect.Effect<void, StaticToolError>>()
      expectTypeOf(
        ctx.act({
          host: "shell",
          op: "progress",
          args: { call: "c", value: "line\n" },
        }),
      ).toExtend<Effect.Effect<void, StaticToolError>>()
      expectTypeOf(
        ctx.act({
          host: "shell",
          op: "progress",
          args: { call: "c", value: { output: "line\n" } },
        }),
      ).toExtend<Effect.Effect<void, StaticToolError>>()
      expectTypeOf(
        ctx.act({
          host: "lookup",
          op: "progress",
          args: { call: "c", value: { phase: "searching" } },
        }),
      ).toExtend<Effect.Effect<void, DynamicToolError>>()
      expectTypeOf(
        ctx.act({
          host: "lookup",
          op: "succeed",
          args: {
            call: "c",
            result: {
              structured: { answer: 42 },
              content: [{ type: "text", text: "42" }],
            },
          },
        }),
      ).toExtend<Effect.Effect<void, DynamicToolError>>()

      expectTypeOf<Effect.Success<
        ReturnType<typeof ctx.hosts.shell.succeed>
      >>().toEqualTypeOf<void>()
      expectTypeOf<Effect.Success<
        ReturnType<typeof ctx.hosts.lookup.progress>
      >>().toEqualTypeOf<void>()

      const calls = ctx.hosts.shell.calls()
      expectTypeOf<Effect.Success<typeof calls>>().toEqualTypeOf<
        ReadonlyArray<ToolCallSummary<ShellInput>>
      >()
      const take = ctx.hosts.shell.take("call_shell")
      type Taken = Effect.Success<typeof take>
      expectTypeOf<Taken>().toEqualTypeOf<ToolCall<ShellInput>>()
      expectTypeOf<Taken["id"]>().toEqualTypeOf<string>()
      expectTypeOf<Taken["input"]>().toEqualTypeOf<ShellInput>()
      expectTypeOf<Effect.Success<ReturnType<Taken["awaitCancelled"]>>>().toEqualTypeOf<void>()
      const dynamicTake = ctx.hosts.lookup.take("call_lookup")
      expectTypeOf<Effect.Success<typeof dynamicTake>>().toEqualTypeOf<
        ToolCall<DynamicToolInput>
      >()
    }
    void check
  })

  it("rejects wrong tool ops, arguments and results", () => {
    const check = (ctx: Ctx) => {
      // @ts-expect-error wrong shell result
      ctx.act({ host: "shell", op: "succeed", args: { call: "c", result: { output: 1 } } })
      // @ts-expect-error wrong shell progress value
      ctx.act({ host: "shell", op: "progress", args: { call: "c", value: 1 } })
      // @ts-expect-error missing call
      ctx.act({ host: "shell", op: "fail", args: { error: "boom" } })
      // @ts-expect-error dynamic succeed requires a ToolOutput
      ctx.act({ host: "lookup", op: "succeed", args: { call: "c", result: { output: "x" } } })
      // @ts-expect-error dynamic progress value is a record
      ctx.act({ host: "lookup", op: "progress", args: { call: "c", value: "line" } })
      // @ts-expect-error unknown op
      ctx.act({ host: "shell", op: "finish", args: { call: "c" } })
      // @ts-expect-error tool hosts have no lifecycle
      ctx.act({ host: "env", op: "start", args: { host: "shell" } })
      // @ts-expect-error tool hosts have no lifecycle
      ctx.act({ host: "env", op: "stop", args: { host: "shell" } })
      // @ts-expect-error wrong helper result
      ctx.hosts.shell.succeed("c", { output: 1 })
      // @ts-expect-error wrong helper value
      ctx.hosts.lookup.progress("c", "line")
    }
    void check
  })

  it("types handle callbacks for static and dynamic tool specs", () => {
    const staticHandle = tool("shell", {
      handle: ({ input, progress }) => {
        expectTypeOf(input).toEqualTypeOf<ShellInput>()
        expectTypeOf(progress).toBeFunction()
        return Effect.succeed({ output: "ok\n", exit: 0 })
      },
    })
    expectTypeOf(staticHandle).toExtend<StaticToolHost<"shell">>()

    const dynamicHandle = tool(lookupSpec, {
      handle: ({ id, input, progress }) => {
        expectTypeOf(id).toEqualTypeOf<string>()
        expectTypeOf(input).toEqualTypeOf<DynamicToolInput>()
        expectTypeOf(progress).toBeFunction()
        return Effect.succeed({
          structured: { answer: 42 },
          content: [],
        })
      },
    })
    expectTypeOf(dynamicHandle).toExtend<DynamicToolHost>()

    const badStatic = () =>
      // @ts-expect-error wrong handler result
      tool("shell", { handle: () => Effect.succeed({ output: 1 }) })
    const badDynamic = () =>
      // @ts-expect-error wrong dynamic handler result
      tool(lookupSpec, { handle: () => Effect.succeed({ output: "x" }) })
    void badStatic
    void badDynamic

    const valid = () =>
      OpenCodeDriver.use({ hosts }, (ctx) => Effect.succeed(ctx.artifacts))
    void valid
  })
})
