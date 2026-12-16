import { defineScript, Llm } from "opencode-drive"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Stream from "effect/Stream"

export default defineScript({
  run: ({ tui, ui, llm }) =>
    Effect.gen(function* () {
      yield* llm.serve(() => Stream.make(Llm.finish("stop")))
      yield* tui.close()
      const closed = Exit.isFailure(yield* Effect.exit(ui.state()))
      if (!closed)
        yield* Effect.fail(
          new Error("primary TUI remained connected after tui.close()"),
        )
    }),
})
