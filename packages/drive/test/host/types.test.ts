import { describe, expectTypeOf, it } from "@effect/vitest"
import { Effect, Stream } from "effect"
import type { Scope } from "effect"
import { Llm, OpenCodeDriver, gui, llm, tui } from "../../src/index.js"
import type {
  EnvError,
  GuiError,
  Host,
  HostError,
  HostNetwork,
  HostsContext,
  LlmError,
  OpenCodeDriverError,
  TuiError,
  TuiHost,
} from "../../src/index.js"
import type { Frontend, Image, Terminal } from "../../src/client/protocol.js"

type NoOps = Record<never, never>
type NoQueries = Record<never, never>
type NoHelpers = Record<never, never>

const service: Host<unknown, NoOps, NoQueries, NoHelpers> = {
  kind: "service",
  open: "auto",
  lifecycle: false,
  start: () => Effect.succeed(undefined),
  act: () => Effect.die(new Error("service host has no ops")),
  stop: () => Effect.void,
  queries: () => ({}),
  helpers: () => ({}),
}

const manualService: Host<unknown, NoOps, NoQueries, NoHelpers, "manual"> = {
  kind: "service",
  open: "manual",
  lifecycle: false,
  start: () => Effect.succeed(undefined),
  act: () => Effect.die(new Error("manual service host has no ops")),
  stop: () => Effect.void,
  queries: () => ({}),
  helpers: () => ({}),
}

const hosts = {
  alice: tui(),
  bob: tui({ open: "manual" }),
  service,
  manualService,
}

type Ctx = HostsContext<typeof hosts>

const guiHosts = {
  desktop: gui(),
  desktopManual: gui({ open: "manual" }),
}

type GuiCtx = HostsContext<typeof guiHosts>

declare const element: Frontend.Element
declare const semanticNode: Frontend.SemanticNode

describe("hosts core types", () => {
  it("keeps literal open and always-available recording marks", () => {
    expectTypeOf(tui()["open"]).toEqualTypeOf<"auto">()
    expectTypeOf(tui({ open: "manual" })["open"]).toEqualTypeOf<"manual">()
    expectTypeOf(tui({ keypressOverlay: true })).toExtend<TuiHost<{ readonly keypressOverlay: true }>>()
    expectTypeOf<"recording" extends keyof Ctx["hosts"]["bob"] ? true : false>().toEqualTypeOf<true>()
    expectTypeOf<"recording" extends keyof Ctx["hosts"]["alice"] ? true : false>().toEqualTypeOf<true>()
    expectTypeOf<keyof Ctx["hosts"]["bob"]["recording"]>().toEqualTypeOf<"mark">()
    expectTypeOf<ReturnType<Ctx["hosts"]["bob"]["recording"]["mark"]>>().toEqualTypeOf<
      Effect.Effect<void, OpenCodeDriverError>
    >()
  })

  it("rejects removed script-level replay and recording options", () => {
    const rejectsTuiRecording = () => {
      // @ts-expect-error recording was removed from tui() options
      return tui({ recording: true })
    }
    const rejectsGuiRecording = () => {
      // @ts-expect-error recording was removed from gui() options
      return gui({ recording: true })
    }
    const rejectsReplay = () => {
      // @ts-expect-error replay was removed from driver options
      return OpenCodeDriver.use({ hosts, replay: false }, () => Effect.void)
    }
    const rejectsUseExport = () => {
      // @ts-expect-error export is a runner option, not a script option
      return OpenCodeDriver.use({ hosts, export: ["video"] }, () => Effect.void)
    }
    const rejectsUseRunnerOptions = () => {
      // @ts-expect-error exports come only from the CLI runner
      return OpenCodeDriver.use({ hosts }, () => Effect.void, { export: ["video"] })
    }
    const acceptsMakeExport = () =>
      OpenCodeDriver.make({ hosts, export: ["replay", "video"] })
    void rejectsTuiRecording
    void rejectsGuiRecording
    void rejectsReplay
    void rejectsUseExport
    void rejectsUseRunnerOptions
    void acceptsMakeExport
  })

  it("types the llm host respond args and queries", () => {
    expectTypeOf(llm()["open"]).toEqualTypeOf<"auto">()
    expectTypeOf(llm()["kind"]).toEqualTypeOf<"service">()
    expectTypeOf(llm()["lifecycle"]).toEqualTypeOf<false>()
    expectTypeOf(llm({ requestTimeout: 1, settlementTimeout: 2 })).toExtend<Host<any, any, any, any, "auto", any>>()
    const check = (ctx: HostsContext<{ llm: ReturnType<typeof llm> }>) => {
      expectTypeOf(
        ctx.act({
          host: "llm",
          op: "respond",
          args: { call: "llm#1", outputs: [Llm.text("hi")] },
        }),
      ).toExtend<Effect.Effect<void, LlmError | HostError>>()
      expectTypeOf<Effect.Success<ReturnType<typeof ctx.hosts.llm.take>>["call"]>().toEqualTypeOf<string>()
      expectTypeOf<Effect.Success<ReturnType<typeof ctx.hosts.llm.calls>>>().toExtend<ReadonlyArray<unknown>>()
      ctx.hosts.llm.queue(Llm.text("hi"))
      ctx.hosts.llm.send(Llm.text("hi"))
      ctx.hosts.llm.serve(() => Stream.make(Llm.text("hi")))
      ctx.hosts.llm.title(() => Effect.succeed("Title"))
      ctx.hosts.llm.take()
      ctx.hosts.llm.take("llm#1")
      ctx.hosts.llm.respond("llm#1", [Llm.text("hi")])
      // @ts-expect-error missing respond args
      ctx.act({ host: "llm", op: "respond" })
      // @ts-expect-error missing call
      ctx.act({ host: "llm", op: "respond", args: { outputs: [] } })
      // @ts-expect-error wrong call type
      ctx.act({ host: "llm", op: "respond", args: { call: 1, outputs: [] } })
      // @ts-expect-error outputs must be Llm outputs
      ctx.act({ host: "llm", op: "respond", args: { call: "llm#1", outputs: ["nope"] } })
      // @ts-expect-error outputs must be Llm outputs
      ctx.hosts.llm.respond("llm#1", ["nope"])
      // @ts-expect-error unknown llm op
      ctx.act({ host: "llm", op: "queue", args: {} })
    }
    void check
  })

  it("types replies and helpers per host and op", () => {
    const check = (ctx: Ctx) => {
    expectTypeOf(ctx.act).toBeFunction()
    expectTypeOf(ctx.act({ host: "alice", op: "submit", args: { text: "hi" } })).toExtend<
      Effect.Effect<void, TuiError | HostError>
    >()
    expectTypeOf(ctx.act({ host: "env", op: "cut" })).toExtend<
      Effect.Effect<number, EnvError>
    >()
    const cut = ctx.act({ host: "env", op: "cut" })
    const submit = ctx.act({ host: "alice", op: "submit", args: { text: "hi" } })
    expectTypeOf<Effect.Success<typeof cut>>().toEqualTypeOf<number>()
    expectTypeOf<Effect.Success<typeof submit>>().toEqualTypeOf<void>()
    expectTypeOf<Effect.Success<ReturnType<typeof ctx.hosts.alice.submit>>>().toEqualTypeOf<void>()
    expectTypeOf<Effect.Success<ReturnType<typeof ctx.hosts.alice.capture>>>().toEqualTypeOf<
      Terminal.CapturedFrame
    >()
    expectTypeOf<Effect.Success<ReturnType<typeof ctx.hosts.alice.state>>>().toEqualTypeOf<
      Frontend.State
    >()
    expectTypeOf(ctx.hosts.alice.submit("hi")).toExtend<Effect.Effect<void, TuiError | HostError>>()
    expectTypeOf(ctx.hosts.alice.arrow("down")).toExtend<Effect.Effect<void, TuiError | HostError>>()
    expectTypeOf(ctx.hosts.alice.click(1, { x: 2, y: 3 })).toExtend<
      Effect.Effect<void, TuiError | HostError>
    >()
    expectTypeOf(ctx.hosts.alice.focus(element)).toExtend<
      Effect.Effect<void, TuiError | HostError>
    >()
    expectTypeOf(ctx.hosts.alice.click(element)).toExtend<
      Effect.Effect<void, TuiError | HostError>
    >()
    expectTypeOf(ctx.hosts.alice.click(semanticNode)).toExtend<
      Effect.Effect<void, TuiError | HostError>
    >()
    expectTypeOf(ctx.act({ host: "alice", op: "focus", args: { target: element } })).toExtend<
      Effect.Effect<void, TuiError | HostError>
    >()
    expectTypeOf(ctx.act({ host: "alice", op: "click", args: { target: semanticNode } })).toExtend<
      Effect.Effect<void, TuiError | HostError>
    >()
    expectTypeOf(ctx.hosts.alice.mouse({ action: "move", x: 1, y: 2 })).toExtend<
      Effect.Effect<void, TuiError | HostError>
    >()
    expectTypeOf(ctx.hosts.alice.resize({ cols: 80, rows: 24 })).toExtend<
      Effect.Effect<void, TuiError | HostError>
    >()
    expectTypeOf<"network" extends keyof Ctx ? true : false>().toEqualTypeOf<false>()
    }
    void check
    expectTypeOf<"network" extends keyof Ctx ? true : false>().toEqualTypeOf<false>()
    const withNetwork = (ctx: HostsContext<typeof hosts, true>) => {
      expectTypeOf(ctx.network).toEqualTypeOf<HostNetwork>()
    }
    void withNetwork
    const networkUse = () =>
      OpenCodeDriver.use({ hosts, network: true }, (ctx) => {
        expectTypeOf(ctx.network).toEqualTypeOf<HostNetwork>()
        return Effect.void
      })
    const noNetworkUse = () =>
      OpenCodeDriver.use({ hosts }, (ctx) => {
        // @ts-expect-error network is unavailable unless network: true
        void ctx.network
        return Effect.void
      })
    void networkUse
    void noNetworkUse
  })

  it("rejects invalid hosts, ops, args and env actions", () => {
    const check = (ctx: Ctx) => {
      // @ts-expect-error unknown host
      ctx.act({ host: "carol", op: "submit", args: { text: "x" } })
      // @ts-expect-error unknown op
      ctx.act({ host: "alice", op: "nope" })
      // @ts-expect-error wrong args
      ctx.act({ host: "alice", op: "submit", args: { text: 1 } })
      // @ts-expect-error missing args
      ctx.act({ host: "alice", op: "submit" })
      // @ts-expect-error args on a parameterless op
      ctx.act({ host: "alice", op: "enter", args: {} })
      // @ts-expect-error args on a parameterless env op
      ctx.act({ host: "env", op: "cut", args: {} })
      // @ts-expect-error env start of an auto host
      ctx.act({ host: "env", op: "start", args: { host: "alice" } })
      // @ts-expect-error env start of a non-lifecycle manual host
      ctx.act({ host: "env", op: "start", args: { host: "manualService" } })
      // @ts-expect-error env stop of a non-lifecycle host
      ctx.act({ host: "env", op: "stop", args: { host: "service" } })
      // @ts-expect-error env stop of a non-lifecycle manual host
      ctx.act({ host: "env", op: "stop", args: { host: "manualService" } })
      // @ts-expect-error restart only accepts server
      ctx.act({ host: "env", op: "restart", args: { host: "bob" } })
      // @ts-expect-error wrong helper argument
      ctx.hosts.alice.focus("prompt")
      // focus accepts elements but not semantic nodes
      // @ts-expect-error wrong focus argument
      ctx.hosts.alice.focus(semanticNode)
      // @ts-expect-error wrong click argument
      ctx.hosts.alice.click("1")
      ctx.hosts.alice.recording.mark("label")
      ctx.act({ host: "env", op: "start", args: { host: "bob" } })
      ctx.act({ host: "env", op: "start", args: { host: "server" } })
      ctx.act({ host: "env", op: "stop", args: { host: "alice" } })
      ctx.act({ host: "env", op: "stop", args: { host: "server" } })
      ctx.act({ host: "env", op: "restart", args: { host: "server" } })
      ctx.act({ host: "env", op: "network", args: { latencyMs: 10 } })
      ctx.act({ host: "env", op: "heal" })
      ctx.act({ host: "bob", op: "enter" })
    }
    void check
  })

  it("types the gui host operations, queries and lifecycle", () => {
    expectTypeOf(gui()["open"]).toEqualTypeOf<"auto">()
    expectTypeOf(gui({ open: "manual" })["open"]).toEqualTypeOf<"manual">()
    expectTypeOf(gui()["surface"]).toEqualTypeOf<"image">()
    expectTypeOf(gui()["lifecycle"]).toEqualTypeOf<true>()
    const check = (ctx: GuiCtx) => {
      expectTypeOf(
        ctx.act({ host: "desktop", op: "submit", args: { text: "hi" } }),
      ).toExtend<Effect.Effect<void, GuiError | HostError>>()
      expectTypeOf<
        Effect.Success<ReturnType<typeof ctx.hosts.desktop.captureImage>>
      >().toEqualTypeOf<Image.CapturedFrame>()
      expectTypeOf<
        Effect.Success<ReturnType<typeof ctx.hosts.desktop.screenshot>>
      >().toEqualTypeOf<string>()
      expectTypeOf<
        Effect.Success<ReturnType<typeof ctx.hosts.desktop.snapshot>>
      >().toEqualTypeOf<Frontend.SemanticSnapshot>()
      expectTypeOf(ctx.hosts.desktop.submit("hi")).toExtend<
        Effect.Effect<void, GuiError | HostError>
      >()
      // @ts-expect-error terminal capture is not a gui query
      ctx.hosts.desktop.capture
      // @ts-expect-error recording is not a gui query
      ctx.hosts.desktop.recording
      ctx.act({ host: "env", op: "start", args: { host: "desktopManual" } })
      // @ts-expect-error env cannot start an auto gui host
      ctx.act({ host: "env", op: "start", args: { host: "desktop" } })
      ctx.act({ host: "env", op: "stop", args: { host: "desktop" } })
      // @ts-expect-error wrong args
      ctx.act({ host: "desktop", op: "submit", args: { text: 1 } })
    }
    void check
  })

  it("rejects reserved host keys", () => {
    const reserved = () => {
      // @ts-expect-error env is reserved
      return OpenCodeDriver.use({ hosts: { env: tui() } }, () => Effect.void)
    }
    const reservedServer = () => {
      // @ts-expect-error server is reserved
      return OpenCodeDriver.use({ hosts: { server: tui() } }, () => Effect.void)
    }
    const valid = () =>
      OpenCodeDriver.use({ hosts }, (ctx) => Effect.succeed(ctx.artifacts))
    const requiresHosts = () => {
      // @ts-expect-error hosts is required
      return OpenCodeDriver.use({}, () => Effect.void)
    }
    void reserved
    void reservedServer
    void valid
    void requiresHosts
  })

  it("make returns a context with settle", () => {
    const check = () => {
      const driver = OpenCodeDriver.make({ hosts })
      return Effect.scoped(driver).pipe(
        Effect.map((ctx) => {
          expectTypeOf<typeof ctx.artifacts>().toEqualTypeOf<string>()
          expectTypeOf<Effect.Success<ReturnType<typeof ctx.settle>>>().toEqualTypeOf<
            import("../../src/driver/report.js").RunReport
          >()
          return ctx.directory
        }),
      )
    }
    void check
    const scopeCheck = () =>
      OpenCodeDriver.make({ hosts: { alice: tui() } }).pipe(Effect.scoped)
    void scopeCheck
    const acceptsScope = (scope: Scope.Scope) => scope
    void acceptsScope
  })
})
