import { defineScript, Llm } from "opencode-drive"
import * as Effect from "effect/Effect"
import * as Stream from "effect/Stream"

export default defineScript({
  run: ({ ui, llm }) =>
    Effect.gen(function* () {
      yield* llm.serve(() => Stream.make(Llm.finish("stop")))
      const appeared = yield* Effect.matchEffect(
        ui.waitFor("this text never appears", { timeout: 50 }),
        {
          onFailure: (error) => Effect.succeed(error._tag),
          onSuccess: () => Effect.succeed("matched"),
        },
      )
      console.log(`caught wait timeout: ${appeared}`)
    }),
})
