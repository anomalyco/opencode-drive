import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import * as Effect from "effect/Effect"
import * as Process from "../instance/process.js"
import { prepareModule } from "../script/tooling.js"

export interface RunOptions {
  readonly dev?: string
  readonly gui?: string
}

export const runProgram = Effect.fn("Cli.runProgram")((
  file: string,
  options: RunOptions = {},
) =>
  Effect.acquireUseRelease(
    Effect.tryPromise({
      try: () => mkdtemp(join(tmpdir(), "opencode-drive-run-")),
      catch: (cause) => cause,
    }),
    (artifacts) =>
      Effect.gen(function* () {
        const runner = yield* Effect.tryPromise({
          try: () => prepareModule(artifacts, resolve(file)),
          catch: (cause) => cause,
        })
        // Flags are resolved here and passed to the runner through the
        // environment. The *_FORCE markers make an explicit CLI flag win over
        // script options; without them the runner treats these as ambient
        // defaults (CLI flag > script option > ambient env > default binary).
        const env: Record<string, string> = {}
        if (options.dev !== undefined) {
          env.OPENCODE_DRIVE_DEV = resolve(options.dev)
          env.OPENCODE_DRIVE_DEV_FORCE = "1"
        }
        if (options.gui !== undefined) {
          env.OPENCODE_DRIVE_GUI = resolve(options.gui)
          env.OPENCODE_DRIVE_GUI_FORCE = "1"
        }
        const result = yield* Process.run([process.execPath, runner], {
          extendEnv: true,
          ...(Object.keys(env).length === 0 ? {} : { env }),
          stdin: "inherit",
          stdout: "inherit",
          stderr: "inherit",
        })
        if (result.status !== 0)
          return yield* Effect.fail(new Error(`program exited with status ${result.status}`))
        return undefined
      }),
    (artifacts) => Effect.promise(() => rm(artifacts, { recursive: true, force: true })),
  ),
)
