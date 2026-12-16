import { Llm, OpenCodeDriver, llm } from "../../src/index.js"
import * as Stream from "effect/Stream"

export default OpenCodeDriver.use(
  {
    hosts: {
      llm: llm(),
    },
  },
  ({ hosts }) => hosts.llm.serve(() => Stream.make(Llm.finish("stop"))),
)
