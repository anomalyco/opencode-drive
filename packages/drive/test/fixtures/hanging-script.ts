import { Llm, OpenCodeDriver, llm, tui } from "opencode-drive"
import * as Effect from "effect/Effect"
import * as Stream from "effect/Stream"

export default OpenCodeDriver.use(
  {
    hosts: {
      tui: tui(),
      llm: llm(),
    },
  },
  ({ hosts }) =>
    Effect.gen(function* () {
      yield* hosts.llm.serve(() => Stream.make(Llm.finish("stop")))
      yield* Effect.never
    }),
)
