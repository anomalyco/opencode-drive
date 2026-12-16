import { defineScript, Llm } from "opencode-drive"
import * as Effect from "effect/Effect"
import * as Stream from "effect/Stream"

export default defineScript({
  run: ({ llm }) => Effect.gen(function* () {
    yield* llm.serve(() => Stream.make(Llm.finish("stop")))
    yield* Effect.never
  }),
})
