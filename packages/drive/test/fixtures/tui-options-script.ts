import { defineScript, Llm } from "opencode-drive"
import * as Effect from "effect/Effect"
import * as Stream from "effect/Stream"

export default defineScript({
  tui: { recording: true, pointerOverlay: true, viewport: { cols: 90, rows: 30 } },
  run: ({ artifacts, tui, tuis, llm }) =>
    Effect.gen(function* () {
      yield* llm.serve(() => Stream.make(Llm.finish("stop")))
      const secondary = yield* tuis.launch()
      yield* Effect.tryPromise(() =>
        Bun.write(
          `${artifacts}/tui-options.json`,
          `${JSON.stringify({
            primaryRecording: tui.recording !== undefined,
            secondaryRecording: secondary.recording !== undefined,
          })}\n`,
        ),
      )
    }),
})
