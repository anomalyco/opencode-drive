import { OpenCodeDriver, Llm, llm, tui } from "opencode-drive"
import { Effect } from "effect"
import * as Stream from "effect/Stream"

export default OpenCodeDriver.use(
  {
    keepArtifacts: true,
    hosts: {
      tui: tui({ pointerOverlay: true }),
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
        Effect.as(null),
        Effect.catch((error) => Effect.succeed(error instanceof Error ? error.message : String(error))),
      )
      yield* Effect.tryPromise(() =>
        Bun.write(
          `${artifacts}/pointer-options.json`,
          JSON.stringify({
            primaryRecording: hosts.tui.recording.path !== undefined,
            secondaryRecording: hosts.secondary.recording.path !== undefined,
            rejected,
          }),
        ),
      )
    }),
)
