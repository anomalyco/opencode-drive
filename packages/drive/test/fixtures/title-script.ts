import { Llm, OpenCodeDriver, llm } from "opencode-drive"
import * as Effect from "effect/Effect"

export default OpenCodeDriver.use(
  {
    keepArtifacts: true,
    hosts: {
      llm: llm(),
    },
  },
  ({ hosts }) =>
    Effect.gen(function* () {
      yield* hosts.llm.title(() => Effect.succeed("Custom title"))
      yield* hosts.llm.send(Llm.text("Normal response"))
    }),
)
