import { OpenCodeDriver, Llm, llm, tui } from "opencode-drive"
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
      const appeared = yield* Effect.matchEffect(
        hosts.tui.waitFor("this text never appears", { timeout: 50 }),
        {
          onFailure: (error) => Effect.succeed(error._tag),
          onSuccess: () => Effect.succeed("matched"),
        },
      )
      console.log(`caught wait timeout: ${appeared}`)
    }),
)
