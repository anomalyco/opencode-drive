import { Llm, OpenCodeDriver, llm, tui, type TuiHelpers } from "../../src/index.js"
import * as Effect from "effect/Effect"
import * as Stream from "effect/Stream"

export default OpenCodeDriver.use({
  opencode: { dev: process.env.OPENCODE_DEV },
  hosts: {
    tui: tui(),
    llm: llm(),
  },
  setup: ({ fs }) => fs.writeFile(
    "src/garden.ts",
    [
      "export const flowers = [\"aster\", \"dahlia\", \"iris\"]",
      "export const count = flowers.length",
      "",
    ].join("\n"),
  ),

}, ({ hosts }) =>
    Effect.gen(function* () {
      let phase = 0
      let title = 0

      yield* hosts.llm.serve((request) => {
        if (isTitleRequest(request.body)) {
          return Stream.make(
            Llm.text(title++ === 0 ? "Garden inventory" : "Project follow-up"),
          )
        }

        if (JSON.stringify(request.body).includes("ALT_DOWN_ROUTE_PROBE"))
          return Stream.make(Llm.text("Alt-down route probe complete."))

        if (phase === 0) {
          phase++
          return Stream.make(
            Llm.reasoning("I should read the source before answering."),
            Llm.toolCall({
              index: 0,
              id: "call_read_garden",
              name: "read",
              input: { path: "src/garden.ts" },
            }),
            Llm.finish("tool-calls"),
          )
        }
        if (phase === 1) {
          phase++
          return Stream.make(
            Llm.text(
              "Session one complete: the garden contains aster, dahlia, and iris.",
            ),
          )
        }
        if (phase === 2) {
          phase++
          return Stream.make(
            Llm.reasoning("I will search for the exported count."),
            Llm.toolCall({
              index: 0,
              id: "call_grep_count",
              name: "grep",
              input: { pattern: "count", path: "src", include: "*.ts" },
            }),
            Llm.finish("tool-calls"),
          )
        }
        if (phase === 3) {
          phase++
          return Stream.make(
            Llm.text(
              "Session two complete: the project exports count from src/garden.ts.",
            ),
          )
        }

        return Stream.make(
          Llm.text("Back in session one: there are exactly three flowers."),
        )
      })

      yield* hosts.tui.submit("Read src/garden.ts and list every flower.")
      yield* hosts.tui.waitFor("Session one complete", { timeout: 20_000 })
      yield* hosts.tui.screenshot("sessions-first")

      yield* leader(hosts.tui, "n")
      yield* hosts.tui.waitFor((state) => state.focused.editor)
      yield* hosts.tui.submit("Find where the project exports count.")
      yield* hosts.tui.waitFor("Session two complete", { timeout: 20_000 })
      yield* hosts.tui.screenshot("sessions-second")

      yield* hosts.tui.press("tab", { ctrl: true })
      yield* hosts.tui.waitFor("Session one complete")

      yield* hosts.tui.press("down", { meta: true })
      yield* hosts.tui.waitFor("Session two complete")
      yield* hosts.tui.submit("ALT_DOWN_ROUTE_PROBE")
      yield* hosts.tui.waitFor("Alt-down route probe complete", { timeout: 20_000 })

      yield* leader(hosts.tui, "l")
      yield* hosts.tui.waitFor("Sessions")
      yield* hosts.tui.arrow("down")
      yield* hosts.tui.enter()
      yield* hosts.tui.waitFor("Session one complete")

      yield* hosts.tui.submit("How many flowers were there?")
      yield* hosts.tui.waitFor("exactly three flowers", { timeout: 20_000 })
      yield* hosts.tui.screenshot("sessions-returned")
    }),
)

const leader = Effect.fn("leader")(function* (
  ui: TuiHelpers,
  key: string,
) {
  yield* ui.press("x", { ctrl: true })
  yield* ui.press(key)
})

function isTitleRequest(body: unknown) {
  return JSON.stringify(body).includes("title generator")
}
