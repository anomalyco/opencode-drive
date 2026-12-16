import { OpenCodeDriver, Llm, llm, tui } from "opencode-drive"
import { Effect } from "effect"
import * as Stream from "effect/Stream"

export default OpenCodeDriver.use(
  {
    keepArtifacts: true,
    hosts: {
      tui: tui({ recording: true }),
      secondary: tui({ open: "manual" }),
      rejected: tui({ open: "manual", pointerOverlay: true }),
      llm: llm(),
    },
  },
  ({ act, artifacts, hosts }) =>
    Effect.gen(function* () {
      yield* hosts.llm.serve(() => Stream.make(Llm.finish("stop")))
      yield* act({ host: "env", op: "start", args: { host: "secondary" } })
      const rejected = yield* act({ host: "env", op: "start", args: { host: "rejected" } }).pipe(
        Effect.flip,
      )
      yield* Effect.tryPromise(() =>
        Bun.write(
          `${artifacts}/pointer-options.json`,
          JSON.stringify({
            primaryRecording: hosts.tui.recording !== undefined,
            secondaryRecording:
              (hosts.secondary as { readonly recording?: unknown }).recording !== undefined,
            rejected: rejected.message,
          }),
        ),
      )
    }),
)
