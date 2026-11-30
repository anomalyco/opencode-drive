import { Effect, Llm, defineScript } from "opencode-drive"

// Run against a built Rune app or a rune-desktop checkout (built first):
//   opencode-drive start --name rune-smoke --script test/manual/rune-smoke.ts --rune "$RUNE_DESKTOP"
export default defineScript({
  launch: "gui-rune",
  project: {
    git: true,
    files: { "README.md": "# Rune smoke test\n" },
  },
  run: ({ ui, llm }) =>
    Effect.gen(function* () {
      yield* llm.queue(Llm.text("RUNE_SMOKE_OK"))
      yield* ui.submit("Run the Rune smoke test.")
      yield* ui.waitFor("RUNE_SMOKE_OK", { timeout: 30_000 })
      const node = yield* ui.getNode({ role: "button", label: "Copy response" })
      console.log(`copy button at element ${node.element}`)
      console.log(yield* ui.screenshot("rune-smoke"))
    }),
})
