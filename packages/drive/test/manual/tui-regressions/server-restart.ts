import { Llm, OpenCodeDriver, llm, tui } from "../../../src/index.js"
import { Config, Effect } from "effect"

export default OpenCodeDriver.use(
  {
    opencode: { dev: process.env.OPENCODE_DEV },
    hosts: {
      tui: tui({ open: "manual" }),
      llm: llm(),
    },
  },
  ({ act, hosts, artifacts }) =>
    Effect.gen(function* () {
      const ui = hosts.tui
      const llm = hosts.llm
      yield* Config.String("OPENCODE_DRIVE_DB")
      yield* act({ host: "env", op: "start", args: { host: "tui" } })

      yield* llm.queue(Llm.text("before-restart-response"))
      yield* ui.submit("before-restart-prompt")
      yield* ui.waitFor("before-restart-response", { timeout: 5_000 })

      yield* act({ host: "env", op: "stop", args: { host: "server" } })
      yield* act({ host: "env", op: "start", args: { host: "server" } })

      yield* Effect.sleep(3_000)
      const frame = yield* ui.capture()
      yield* Effect.tryPromise(() =>
        Bun.write(`${artifacts}/after-restart.frame.json`, JSON.stringify(frame, null, 2)),
      )

      yield* ui.waitFor("before-restart-prompt", { timeout: 5_000 })
      yield* llm.queue(Llm.text("after-restart-response"))
      yield* ui.submit("after-restart-prompt")
      yield* ui.waitFor("after-restart-response", { timeout: 5_000 })
    }),
)
