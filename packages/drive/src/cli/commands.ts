import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Schema from "effect/Schema"
import { Frontend, Image, Terminal } from "../client/protocol.js"
import * as OpenCodeUi from "../driver/ui.js"
import { recordLog } from "../log.js"
import * as SimulationConnector from "../simulation/connector.js"
import type { DriveCommand } from "./types.js"
import { appendKeypress, formatArrow, formatPress } from "../recording/keypresses.js"

const commandInfo = {
  "ui.type": true,
  "ui.press": true,
  "ui.enter": false,
  "ui.arrow": true,
  "ui.focus": true,
  "ui.click": true,
  "ui.mouse": true,
  "ui.resize": true,
  "ui.screenshot": "optional",
  "ui.capture": false,
  "ui.captureImage": false,
  "ui.state": false,
  "ui.snapshot": false,
  "ui.matches": true,
  "ui.recording.finish": false,
} as const satisfies Record<DriveCommand["operation"], boolean | "optional">

type CommandName = DriveCommand["operation"]

export function isCommandName(operation: string): operation is CommandName {
  return Object.hasOwn(commandInfo, operation)
}

export function commandAcceptsValue(operation: CommandName) {
  return commandInfo[operation]
}

export class SimulationError extends Error {
  constructor(
    message: string,
    readonly method?: string,
  ) {
    super(message)
    this.name = "SimulationError"
  }
}

export class CommandBatchError extends Error {
  constructor(
    readonly results: ReadonlyArray<{
      readonly command: string
      readonly result: unknown
    }>,
    readonly reason: unknown,
  ) {
    super(reason instanceof Error ? reason.message : String(reason))
    this.name = "CommandBatchError"
  }
}

const callTimeout = 30_000
const ScreenshotParams = Schema.Struct({ name: Schema.optional(Schema.String) })

export async function executeCommands(
  endpoint: string,
  commands: ReadonlyArray<DriveCommand>,
  options?: OpenCodeUi.Options,
) {
  const exit = await Effect.runPromiseExit(
    Effect.scoped(executeBatch(endpoint, commands, options)),
  )
  if (Exit.isSuccess(exit)) return exit.value
  const reason = Cause.squash(exit.cause)
  throw reason instanceof CommandBatchError ? reason : new CommandBatchError([], reason)
}

const executeBatch = Effect.fn("DriveCli.executeBatch")(function* (
  endpoint: string,
  commands: ReadonlyArray<DriveCommand>,
  options?: OpenCodeUi.Options,
) {
  const connection = yield* SimulationConnector.ui(endpoint, {
    connectTimeout: callTimeout,
  }).pipe(
    Effect.mapError(
      (cause) =>
        new SimulationError(
          cause instanceof Error ? cause.message : `cannot connect to ${endpoint}`,
        ),
    ),
  )
  const results: Array<{ readonly command: string; readonly result: unknown }> =
    []
  for (const command of commands) {
    const result = yield* execute(connection, command, options).pipe(
      Effect.mapError((error) => new CommandBatchError(results, error)),
    )
    results.push({ command: command.operation, result })
  }
  return { results }
})

const execute = (
  connection: SimulationConnector.UiConnection,
  command: DriveCommand,
  options?: OpenCodeUi.Options,
): Effect.Effect<unknown, SimulationError> =>
  Effect.suspend(() => {
    recordLog(
      "INFO",
      `ui command ${command.operation} params=${command.value ?? "undefined"}`,
    )
    if (command.operation === "ui.screenshot") {
      const params = Schema.decodeUnknownSync(ScreenshotParams)(
        command.value === undefined ? {} : JSON.parse(command.value),
        { onExcessProperty: "error" },
      )
      return OpenCodeUi.forSurface(connection, options).screenshot(params.name)
    }
    const request = decodeCommand(command)
    return dispatch(connection, request).pipe(
      Effect.tap(() => recordKeypress(request, options?.keypressTimeline)),
    )
  }).pipe(
    Effect.timeoutOrElse({
      duration: callTimeout,
      orElse: () =>
        Effect.fail(
          new SimulationError(
            `timed out after ${callTimeout}ms`,
            command.operation,
          ),
        ),
    }),
    Effect.mapError((cause) =>
      cause instanceof SimulationError
        ? cause
        : new SimulationError(
            cause instanceof Error ? cause.message : String(cause),
            command.operation,
          ),
    ),
    Effect.tap(() =>
      Effect.sync(() =>
        recordLog("INFO", `ui command ${command.operation} completed`),
      ),
    ),
    Effect.tapError((error) =>
      Effect.sync(() =>
        recordLog("ERROR", `ui command ${command.operation} failed: ${error.message}`),
      ),
    ),
  )

const CommandRequest = Schema.Union([Frontend.Request, Terminal.Request, Image.Request])
type CommandRequest = typeof CommandRequest.Type
const decodeCommandRequest = Schema.decodeUnknownSync(CommandRequest)

function decodeCommand(command: DriveCommand): CommandRequest {
  if (command.value === undefined && commandInfo[command.operation] === true)
    throw new Error(`${command.operation} requires a value`)
  const operation = command.operation
  if (operation === "ui.screenshot") throw new Error("ui.screenshot must be decoded by Drive")
  return decodeCommandRequest(
    {
      jsonrpc: "2.0",
      method: operation,
      ...(command.value === undefined
        ? {}
        : { params: JSON.parse(command.value) }),
    },
    { onExcessProperty: "error" },
  )
}

function dispatch(
  connection: SimulationConnector.UiConnection,
  request: CommandRequest,
): Effect.Effect<unknown, unknown> {
  const surface = SimulationConnector.capabilitySurface(request.method)
  if (surface !== undefined && surface !== connection.surface)
    return Effect.fail(
      new SimulationError(
        `${request.method} belongs to the ${surface} surface, but this instance's UI is the ${connection.surface} surface${
          connection.surface === Image.Surface ? "; use ui.captureImage or ui.screenshot" : connection.surface === Terminal.Surface ? "; use ui.capture or ui.screenshot" : ""
        }`,
        request.method,
      ),
    )
  if (
    request.method === "ui.snapshot" &&
    !SimulationConnector.supportsCapability(connection.compatibility, "ui.snapshot")
  )
    return Effect.fail(
      new SimulationError(
        "ui.snapshot is not available on this OpenCode endpoint",
        request.method,
      ),
    )
  if (
    request.method === "ui.click" &&
    request.params.semantic !== undefined &&
    !SimulationConnector.supportsCapability(connection.compatibility, "ui.click.semantic")
  )
    return Effect.fail(
      new SimulationError(
        "semantic ui.click is not available on this OpenCode endpoint",
        request.method,
      ),
    )
  switch (request.method) {
    case "ui.mouse":
      return OpenCodeUi.make(connection).mouse(request.params)
    case "ui.type":
      return connection.rpc["ui.type"](request.params)
    case "ui.press":
      return connection.rpc["ui.press"](request.params)
    case "ui.enter":
      return connection.rpc["ui.enter"]()
    case "ui.arrow":
      return connection.rpc["ui.arrow"](request.params)
    case "ui.focus":
      return connection.rpc["ui.focus"](request.params)
    case "ui.click":
      return connection.rpc["ui.click"](request.params)
    case "ui.resize":
      return connection.rpc["ui.resize"](request.params)
    case "ui.capture":
      return connection.rpc["ui.capture"]()
    case "ui.captureImage":
      return connection.rpc["ui.captureImage"]()
    case "ui.state":
      return connection.rpc["ui.state"]()
    case "ui.snapshot":
      return connection.rpc["ui.snapshot"]()
    case "ui.matches":
      return connection.rpc["ui.matches"](request.params)
    case "ui.recording.finish":
      return connection.rpc["ui.recording.finish"]()
  }
  throw new Error(`unsupported UI method ${request.method}`)
}

function recordKeypress(
  request: CommandRequest,
  timeline: string | undefined,
) {
  if (timeline === undefined) return Effect.void
  switch (request.method) {
    case "ui.press":
      return Effect.promise(() =>
        appendKeypress(
          timeline,
          formatPress(request.params.key, request.params.modifiers),
        ),
      )
    case "ui.enter":
      return Effect.promise(() => appendKeypress(timeline, "Enter"))
    case "ui.arrow":
      return Effect.promise(() =>
        appendKeypress(timeline, formatArrow(request.params.direction)),
      )
    default:
      return Effect.void
  }
}
