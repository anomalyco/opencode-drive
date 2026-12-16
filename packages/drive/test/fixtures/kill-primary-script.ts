import { Llm, OpenCodeDriver, llm, tui } from "opencode-drive"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Stream from "effect/Stream"

export default OpenCodeDriver.use(
  {
    hosts: {
      tui: tui(),
      llm: llm(),
    },
  },
  ({ act, hosts }) =>
    Effect.gen(function* () {
      yield* hosts.llm.serve(() => Stream.make(Llm.finish("stop")))
      yield* act({ host: "env", op: "stop", args: { host: "tui" } })
      const closed = Exit.isFailure(yield* Effect.exit(hosts.tui.state()))
      if (!closed)
        yield* Effect.fail(
          new Error("primary TUI remained connected after stopping the host"),
        )
    }),
)
