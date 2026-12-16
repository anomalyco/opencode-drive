import { Llm, OpenCodeDriver, llm, tui } from "../../../src/index.js"
import { Effect } from "effect"

const attempts = Number(process.env.OPENCODE_DRIVE_ATTEMPTS ?? 20)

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
      for (let index = 0; index < attempts; index++) {
        const prompt = `initial-user-message-${index}`
        const response = `assistant-response-${index}`
        yield* llm.queue(Llm.text(response, { delay: 0, chunkSize: 100 }))
        yield* act({ host: "env", op: "start", args: { host: "tui" } })
        yield* ui.submit(prompt)
        yield* ui.waitFor(response, { timeout: 10_000 })
        if (!(yield* ui.matches(prompt))) {
          const frame = yield* ui.capture()
          yield* Effect.tryPromise(() =>
            Bun.write(`${artifacts}/missing-initial-message.frame.json`, JSON.stringify(frame, null, 2)),
          )
          return yield* Effect.fail(new Error(`initial message disappeared on attempt ${index + 1}`))
        }
        yield* act({ host: "env", op: "stop", args: { host: "tui" } })
      }
      yield* act({ host: "env", op: "stop", args: { host: "server" } })
      console.log(JSON.stringify({ attempts }))
    }),
)
