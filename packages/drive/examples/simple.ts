import { Effect } from "effect"
import { Llm, OpenCodeDriver, llm, tui } from "opencode-drive"

export default OpenCodeDriver.use(
  {
    setup: ({ fs }) => fs.writeFile(
      "src/message.ts",
      'export const message = "Hello from OpenCode Drive"\n',
    ),
    hosts: {
      tui: tui(),
      llm: llm(),
    },
  },
  ({ hosts }) =>
    Effect.gen(function* () {
      yield* hosts.tui.waitFor((state) => state.focused.editor)
      const editor = yield* hosts.tui.getElement({ editor: true, focused: true })
      yield* hosts.tui.focus(editor)

      yield* hosts.tui.submit("What does src/message.ts export?")
      yield* hosts.llm.send(
        Llm.reasoning("I should inspect the small source file first.", {
          delay: 5,
          chunkSize: 10,
        }),
        Llm.pause(100),
        Llm.text(
          'src/message.ts exports `message` with the value "Hello from OpenCode Drive".',
          {
            delay: 10,
            chunkSize: 12,
          },
        ),
      )
      yield* hosts.tui.waitFor("Hello from OpenCode Drive")
      if (!(yield* hosts.tui.matches("OpenCode Drive")))
        throw new Error("the expected response was not visible")

      yield* hosts.tui.screenshot("simple-response")
    }),
)
