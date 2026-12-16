import * as Effect from "effect/Effect"
import type * as Scope from "effect/Scope"
import { OpenCodeDriver, Llm, llm, tool, tui } from "opencode-drive"

type Equal<Left, Right> =
  (<Value>() => Value extends Left ? 1 : 2) extends <Value>() => Value extends Right ? 1 : 2 ? true : false

type Assert<Value extends true> = Value

const hosts = {
  tui: tui({ viewport: { cols: 118, rows: 34 } }),
  client: tui({ viewport: { cols: 118, rows: 34 }, open: "manual" }),
  llm: llm(),
  shell: tool("shell"),
}

const managed = OpenCodeDriver.make({ hosts })
const scoped = Effect.scoped(managed)

export type ManagedRequiresScope = Assert<Equal<Effect.Services<typeof managed>, Scope.Scope>>
export type ScopedIsRunnable = Assert<Equal<Effect.Services<typeof scoped>, never>>

const used = OpenCodeDriver.use({ hosts }, (context) =>
  Effect.gen(function* () {
    yield* context.hosts.llm.queue(Llm.text("Hello"))
    yield* context.hosts.tui.submit("Hello")
    yield* context.act({ host: "env", op: "start", args: { host: "client" } })
    yield* context.hosts.client.waitFor("Hello")
    yield* context.act({ host: "env", op: "stop", args: { host: "client" } })
  }),
)

export type HostsUseIsRunnable = Assert<Equal<Effect.Services<typeof used>, never>>
export type TuiHostIsAuto = Assert<Equal<(typeof hosts.tui)["open"], "auto">>
export type ClientIsManual = Assert<Equal<(typeof hosts.client)["open"], "manual">>
