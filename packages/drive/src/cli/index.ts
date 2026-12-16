#!/usr/bin/env bun
import * as NodeRuntime from "@effect/platform-node/NodeRuntime"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { Effect, Option } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import packageJson from "../../package.json" with { type: "json" }
import { check } from "./check.js"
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
    module: Argument.String("module"),
    dev: Flag.String("dev").pipe(
      Flag.optional,
      Flag.withDescription("Path to an OpenCode development checkout"),
    ),
    gui: Flag.String("gui").pipe(
      Flag.optional,
      Flag.withDescription("For a gui-rune script: an opencode-desktop executable, or a rune-desktop checkout to build"),
    ),
  },
  (config) =>
    executeEffect(
      Effect.try({
        try: () => config.module,
        catch: (error) => error,
      }).pipe(
        Effect.flatMap((module) =>
          runProgram(module, {
            dev: Option.getOrUndefined(config.dev),
            gui: Option.getOrUndefined(config.gui),
          }),
        ),
        Effect.asVoid,
      ),
    ),
).pipe(
  Command.withDescription("Type-check and run an OpenCode Drive script"),
  Command.withExamples([
    {
      command: "opencode-drive run ./drive.ts",
      description: "Run a script",
    },
    {
      command: "opencode-drive run --dev ~/projects/opencode ./drive.ts",
      description: "Run a script against an OpenCode development checkout",
    },
    {
      command: "opencode-drive run --gui ~/projects/rune-desktop ./desktop.ts",
      description: "Run a gui-rune script against a Rune checkout",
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
