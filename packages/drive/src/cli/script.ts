import * as NodeServices from "@effect/platform-node/NodeServices"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import { toStringUnknown } from "effect/Inspectable"
import { logError } from "../log.js"
import { setRunnerOptions, type RunnerOptions } from "../driver/runner-options.js"

const runModuleFileEffect = Effect.fn("DriveCli.runModuleFile")(function* (
  file: string,
  options: RunnerOptions = {},
) {
  setRunnerOptions(options)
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
  const result = yield* Effect.exit(value)
  if (Exit.isSuccess(result)) return undefined
  if (Cause.hasInterruptsOnly(result.cause))
    return yield* Effect.failCause(result.cause)
  logError(formatFailure(Cause.squash(result.cause)))
  process.exit(1)
})

export const runModuleFile = (file: string, options: RunnerOptions = {}) =>
  runModuleFileEffect(file, options).pipe(Effect.provide(NodeServices.layer))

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
