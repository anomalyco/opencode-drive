import { defineScript, Llm } from "../../src/index.js"
import * as Stream from "effect/Stream"

export default defineScript({
  run: ({ llm }) => llm.serve(() => Stream.make(Llm.finish("stop"))),
})
