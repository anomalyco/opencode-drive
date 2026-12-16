import { defineScript, Llm } from "opencode-drive"
import { Effect } from "effect"
import * as Stream from "effect/Stream"

// Recording is deliberately inherited from CLI --record, not declared here.
export default defineScript({
  run: ({ artifacts, tui, tuis, llm }) => Effect.gen(function* () {
    yield* llm.serve(() => Stream.make(Llm.finish("stop")))
    const secondary = yield* tuis.launch()
    const rejected = yield* tuis.launch({ pointerOverlay: true }).pipe(Effect.flip)
    yield* Effect.tryPromise(() => Bun.write(`${artifacts}/pointer-options.json`, JSON.stringify({
      primaryRecording: tui.recording !== undefined,
      secondaryRecording: secondary.recording !== undefined,
      rejected: rejected.message,
    })))
  }),
})
