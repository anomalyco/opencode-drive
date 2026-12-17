#!/usr/bin/env bun
import * as NodeRuntime from "@effect/platform-node/NodeRuntime"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { Effect } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import * as Option from "effect/Option"
import packageJson from "../../package.json" with { type: "json" }
import { check } from "./check.js"
import { parseExportList } from "./export.js"
import { runProgram } from "./run.js"
import { initScript } from "./script-init.js"
import { logError } from "../log.js"

const rawArgs = process.argv.slice(2)
rejectUnsupportedInvocation(rawArgs)

const checkCommand = Command.make(
  "check",
  { file: Argument.String("script") },
  (config) => execute(() => check(config.file)),
).pipe(
  Command.withDescription("Type-check an OpenCode Drive script"),
  Command.withExamples([
    {
      command: "opencode-drive check ./drive.ts",
      description: "Type-check a script with the bundled script API",
    },
  ]),
)

const scriptInitCommand = Command.make(
  "init",
  { file: Argument.String("file") },
  (config) => execute(() => initScript(config.file)),
).pipe(
  Command.withDescription("Create an Effect-native OpenCode Drive script"),
  Command.withExamples([
    {
      command: "opencode-drive script init ./drive.ts",
      description: "Create a type-checkable script without overwriting existing files",
    },
  ]),
)

const scriptCommand = Command.make("script").pipe(
  Command.withDescription("Create and manage OpenCode Drive scripts"),
  Command.withSubcommands([scriptInitCommand]),
)

const runCommand = Command.make(
  "run",
  {
    module: Argument.String("script"),
    export: Flag.optional(Flag.String("export")),
  },
  (config) =>
    executeEffect(
      Effect.try({
        try: () =>
          Option.isNone(config.export)
            ? ([] as const)
            : parseExportList(config.export.value),
        catch: (cause) => cause,
      }).pipe(
        Effect.flatMap((exports) =>
          runProgram(config.module, { export: exports }),
        ),
      ),
    ),
).pipe(
  Command.withDescription("Type-check and run an OpenCode Drive script"),
  Command.withExamples([
    {
      command: "opencode-drive run ./drive.ts",
      description: "Run a script without exporting anything",
    },
    {
      command: "opencode-drive run ./drive.ts --export replay,video",
      description: "Run a script and export its replay and terminal videos",
    },
  ]),
)


const root = Command.make("opencode-drive").pipe(
  Command.withDescription("Drive real and simulated OpenCode instances"),
  Command.withSubcommands([
    scriptCommand,
    checkCommand,
    runCommand,
  ]),
)

Command.runWith(root, { version: packageJson.version })(rawArgs).pipe(
  Effect.provide(NodeServices.layer),
  NodeRuntime.runMain,
)

function rejectUnsupportedInvocation(args: ReadonlyArray<string>) {
  if (args.some((arg) => arg.startsWith("--command."))) {
    logError("command flags are not supported")
    process.exit(1)
  }
  if (args[0] === "run" && args.includes("--")) {
    logError("run does not accept arguments after --")
    process.exit(1)
  }
}

function execute(task: () => Promise<void>) {
  return executeEffect(Effect.tryPromise({ try: task, catch: (error) => error }))
}

function executeEffect<R>(task: Effect.Effect<void, unknown, R>) {
  return task.pipe(
    Effect.catch((error) =>
      Effect.sync(() => {
        logError(error instanceof Error ? error.message : String(error))
        process.exitCode = 1
      }),
    ),
  )
}
