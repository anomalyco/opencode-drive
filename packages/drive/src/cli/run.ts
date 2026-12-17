import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import * as Effect from "effect/Effect"
import type { RunnerOptions } from "../driver/runner-options.js"
import * as Process from "../instance/process.js"
import { prepareModule } from "../script/tooling.js"

export const runProgram = Effect.fn("Cli.runProgram")((
  file: string,
  options: RunnerOptions = {},
) => {
  const script = resolve(file)
  return Effect.acquireUseRelease(
    Effect.tryPromise({
      try: () => mkdtemp(join(tmpdir(), "opencode-drive-run-")),
      catch: (cause) => cause,
    }),
    (artifacts) =>
      Effect.gen(function* () {
        const runner = yield* Effect.tryPromise({
          try: () => prepareModule(artifacts, script, { ...options, script }),
          catch: (cause) => cause,
        })
        const result = yield* Process.run([process.execPath, runner], {
          extendEnv: true,
          stdin: "inherit",
          stdout: "capture",
          stderr: "inherit",
          terminateGraceMs: 10_000,
        })
        yield* Effect.sync(() => forwardRunnerOutput(result.stdout))
        if (result.status !== 0) {
          // The runner already reported its failure; keep its exit status
          // without logging a second wrapper error.
          yield* Effect.sync(() => {
            process.exitCode = result.status ?? 1
          })
        }
        return undefined
      }),
    (artifacts) => Effect.promise(() => rm(artifacts, { recursive: true, force: true })),
  )
})

/**
 * The runner's stdout is kept machine-readable: only Drive's `replay:` and
 * `recording:` lines reach this CLI's stdout; anything else goes to stderr.
 */
function forwardRunnerOutput(output: string) {
  for (const line of output.split("\n")) {
    if (line.length === 0) continue
    if (line.startsWith("replay: ") || line.startsWith("recording: ")) {
      process.stdout.write(`${line}\n`)
    } else {
      process.stderr.write(`${line}\n`)
    }
  }
}
