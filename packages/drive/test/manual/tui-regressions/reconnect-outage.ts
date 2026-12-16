import { OpenCodeDriver, tui } from "../../../src/index.js"
import { Effect } from "effect"

const outage = Number(process.env.OPENCODE_DRIVE_OUTAGE_MS ?? 20_000)

export default OpenCodeDriver.use(
  {
    opencode: { dev: process.env.OPENCODE_DEV },
    hosts: {
      tui: tui({ open: "manual" }),
    },
  },
  ({ act, hosts }) =>
    Effect.gen(function* () {
      yield* act({ host: "env", op: "start", args: { host: "tui" } })
      const tui = hosts.tui
      yield* tui.waitFor("Ask anything", { timeout: 15_000 })

      yield* act({ host: "env", op: "stop", args: { host: "server" } })
      yield* Effect.sleep(outage)
      yield* act({ host: "env", op: "start", args: { host: "server" } })

      yield* tui.waitFor("Ask anything", { timeout: 60_000 })
    }),
)
