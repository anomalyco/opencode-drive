import * as NodeRuntime from "@effect/platform-node/NodeRuntime"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import { toStringUnknown } from "effect/Inspectable"
import * as Logger from "effect/Logger"
import { logError, logExport, setExportReporter } from "../log.js"
import { setRunnerOptions, type RunnerOptions } from "../driver/runner-options.js"

const runModuleFileEffect = Effect.fn("DriveCli.runModuleFile")(function* (
  file: string,
  options: RunnerOptions = {},
) {
  setRunnerOptions(options)
  const result = yield* Effect.exit(
    Effect.gen(function* () {
      const value = yield* Effect.tryPromise({
        try: async () => {
          const module: unknown = await import(pathToFileURL(resolve(file)).href)
          return isRecord(module) ? module.default : undefined
        },
        catch: (cause) => cause,
      })
      if (!isProvidedEffect(value))
        return yield* Effect.fail(
          new Error("program must default-export a fully provided Effect"),
        )
      return yield* value
    }),
  )
  if (Exit.isSuccess(result)) return undefined
  if (!Cause.hasInterruptsOnly(result.cause))
    logError(formatFailure(Cause.squash(result.cause)))
  return yield* Effect.failCause(result.cause)
})

export const runModuleFile = (file: string, options: RunnerOptions = {}) =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* Effect.acquireRelease(
        Effect.sync(() => installCliOutput()),
        (restore) => Effect.sync(restore),
      )
      return yield* runModuleFileEffect(file, options)
    }),
  ).pipe(
    Effect.provide(NodeServices.layer),
    Effect.provideService(Logger.LogToStderr, true),
  )

/**
 * Keeps the CLI runner's stdout reserved for Drive's export lines: Effect's
 * logger already writes to stderr, and console output (including dependency
 * diagnostics such as `[ghostty-vt]`) is routed there too.
 */
function installCliOutput() {
  const originalLog = console.log
  const originalInfo = console.info
  const originalDebug = console.debug
  const toStderr = (...args: Array<unknown>) => console.error(...args)
  console.log = toStderr
  console.info = toStderr
  console.debug = toStderr
  setExportReporter(logExport)
  return () => {
    console.log = originalLog
    console.info = originalInfo
    console.debug = originalDebug
    setExportReporter(undefined)
  }
}

/**
 * Runs the program as the process main fiber so SIGINT/SIGTERM interrupt it
 * and run all scoped finalizers before the runner exits.
 */
export const runModuleFileMain = (file: string, options: RunnerOptions = {}) => {
  NodeRuntime.runMain(runModuleFile(file, options), {
    disableErrorReporting: true,
    teardown: (exit, onExit) => {
      if (Exit.isSuccess(exit)) return onExit(0)
      onExit(Cause.hasInterruptsOnly(exit.cause) ? 130 : 1)
    },
  })
}

function isProvidedEffect(value: unknown): value is Effect.Effect<unknown, unknown> {
  return Effect.isEffect(value)
}

function formatFailure(failure: unknown): string {
  if (!(failure instanceof Error)) return toStringUnknown(failure)
  const cause = failure.cause === undefined ? "" : formatFailure(failure.cause)
  return [failure.message || failure.name, cause].filter(Boolean).join("\nCaused by: ")
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
