import { OpenCodeDriver, Llm, llm, tui } from "opencode-drive"
import * as Effect from "effect/Effect"
import * as Stream from "effect/Stream"

export default OpenCodeDriver.use(
  {
    keepArtifacts: true,
    hosts: {
      tui: tui({ recording: true, pointerOverlay: true, viewport: { cols: 90, rows: 30 } }),
      secondary: tui({ open: "manual" }),
      llm: llm(),
    },
  },
  ({ act, artifacts, hosts }) =>
    Effect.gen(function* () {
      yield* hosts.llm.serve(() => Stream.make(Llm.finish("stop")))
      yield* act({ host: "env", op: "start", args: { host: "secondary" } })
      yield* Effect.tryPromise(() =>
        Bun.write(
          `${artifacts}/tui-options.json`,
          `${JSON.stringify({
            primaryRecording: hosts.tui.recording !== undefined,
            secondaryRecording:
              (hosts.secondary as { readonly recording?: unknown }).recording !== undefined,
          })}\n`,
        ),
      )
    }),
)
