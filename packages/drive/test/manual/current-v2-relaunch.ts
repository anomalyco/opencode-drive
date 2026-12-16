import assert from "node:assert/strict"
import { Effect } from "effect"
import { Llm, OpenCodeDriver, llm, tui } from "opencode-drive"

// Check first, then set OPENCODE_DEV to an isolated V2 checkout and run:
//   OPENCODE_DRIVE_DB=release-relaunch.sqlite bun run --cwd packages/drive drive run test/manual/current-v2-relaunch.ts
export default OpenCodeDriver.use(
  {
    opencode: { dev: process.env.OPENCODE_DEV },
    config: { autoupdate: false },
    hosts: {
      tui: tui({ open: "manual", viewport: { cols: 100, rows: 35 } }),
      llm: llm(),
    },
  },
  ({ act, hosts, opencode }) =>
    Effect.gen(function* () {
      yield* hosts.llm.title(() => Effect.succeed("Drive relaunch"))
      const first = opencode
      yield* act({ host: "env", op: "start", args: { host: "tui" } })
      yield* hosts.llm.queue(Llm.text("BEFORE_RELAUNCH_OK", { delay: 0 }))
      yield* hosts.tui.submit("First generation fixture")
      yield* hosts.tui.waitFor("BEFORE_RELAUNCH_OK")
      const sessionID = (yield* first.session.list({ limit: 1, order: "desc" })).data[0]?.id
      assert(sessionID)
      yield* first.session.wait({ sessionID })
      yield* act({ host: "env", op: "stop", args: { host: "tui" } })
      yield* act({ host: "env", op: "stop", args: { host: "server" } })

      yield* act({ host: "env", op: "start", args: { host: "server" } })
      const second = opencode
      assert.equal((yield* second.session.get({ sessionID })).id, sessionID)
      yield* act({ host: "env", op: "start", args: { host: "tui" } })
      yield* hosts.llm.queue(Llm.text("AFTER_RELAUNCH_OK", { delay: 0 }))
      yield* hosts.tui.submit("Second generation fixture")
      yield* hosts.tui.waitFor("AFTER_RELAUNCH_OK")
      const secondID = (yield* second.session.list({ limit: 1, order: "desc" })).data[0]?.id
      assert(secondID)
      yield* second.session.wait({ sessionID: secondID })
      assert.deepEqual(yield* second.session.inbox.list({ sessionID: secondID }), [])
      assert.equal((yield* hosts.tui.capture()).cols, 100)
      console.log(yield* hosts.tui.screenshot("release-relaunch"))
      yield* act({ host: "env", op: "stop", args: { host: "tui" } })
      yield* act({ host: "env", op: "stop", args: { host: "server" } })
      console.log("CHECKED_SCRIPT_RELAUNCH_OK")
    }).pipe(Effect.timeout("90 seconds")),
)
