import { join } from "node:path"
import * as Effect from "effect/Effect"
import type * as OpenCodeInstance from "../instance/runtime.js"
import type * as SimulationConnector from "../simulation/connector.js"
import { supportsUiCapability } from "../simulation/connector.js"
import type { Frontend } from "../client/protocol.js"
import { finalizeRecording, type FinalizedRecording } from "../recording/finalize.js"
import { appendMark } from "../recording/marks.js"
import type { PointerOverlayOptions } from "../recording/pointer.js"
import { error, type OpenCodeDriverError } from "./error.js"
import * as OpenCodeUi from "./ui.js"
import * as SharedEffect from "./shared.js"

export interface TuiOptions {
  /** Start a terminal recording for video export. */
  readonly record?: boolean
  /** Show recent semantic key presses in screenshots and exported recordings. */
  readonly keypressOverlay?: boolean
  /** Animate real mouse input in exported videos when video is exported. */
  readonly pointerOverlay?: boolean | PointerOverlayOptions
  readonly viewport?: Frontend.ResizeParams
}

export interface Recording {
  /**
   * Label the current instant. Marks become footer annotations in the
   * exported video: the label shows bottom-left from its mark until the
   * next one (an empty label clears it). A no-op when video is not exported.
   */
  readonly mark: (label: string) => Effect.Effect<void, OpenCodeDriverError>
}

interface ManagedRecordingHandle {
  readonly path: string
  readonly timeline: string
  readonly durationMs?: number
  readonly finish: () => Effect.Effect<
    FinalizedRecording,
    OpenCodeDriverError | OpenCodeUi.OperationError
  >
}

interface ManagedTui {
  readonly ui: OpenCodeUi.TerminalUi
  readonly recording: Recording
  /** Internal export handle for settlement; absent when video is not exported. */
  readonly _recording?: ManagedRecordingHandle
  readonly compatibility: SimulationConnector.EndpointCompatibility
  readonly _exitCode: Effect.Effect<number, OpenCodeDriverError>
  readonly _stderrTail: Effect.Effect<string>
}

export const make = Effect.fn("OpenCodeTui.make")(function* (
  instance: OpenCodeInstance.Instance,
  identity: string,
  options: TuiOptions,
  connector: SimulationConnector.Interface,
  compatibility?: SimulationConnector.CompatibilityPolicy,
) {
  const launched = yield* Effect.acquireRelease(
    instance.launchTui(identity, {
      record: options.record === true,
      viewport: options.viewport,
    }).pipe(
      Effect.mapError((cause) => error("tui.launch", cause)),
    ),
    (client) =>
      client.close.pipe(
        Effect.catchCause((cause) =>
          Effect.logError("OpenCode TUI cleanup failed", cause),
        ),
      ),
  )
  const connection = yield* connector.ui(launched.endpoint, { compatibility, surface: "terminal" })
  if (
    options.pointerOverlay &&
    launched.recording !== undefined &&
    !supportsUiCapability(connection, "ui.recording.pointer")
  )
    return yield* Effect.fail(error("tui.launch", "pointerOverlay requires an OpenCode endpoint with ui.recording.pointer"))
  const keypressTimeline = options.keypressOverlay
    ? launched.recording?.timeline ??
      join(instance.artifacts, "hosts", identity, "input.jsonl")
    : undefined
  const ui = OpenCodeUi.make(connection, {
    screenshotDirectory: launched.media,
    ...(keypressTimeline === undefined ? {} : { keypressTimeline }),
  })
  yield* ui.waitFor((state) => state.focused.editor, {
    timeout: 30_000,
    interval: 50,
  })

  const recording = launched.recording
  let managedRecording:
    | {
        readonly finishTimeline: Effect.Effect<
          string,
          OpenCodeDriverError | OpenCodeUi.OperationError
        >
        readonly exportRecording: Effect.Effect<
          FinalizedRecording,
          OpenCodeDriverError | OpenCodeUi.OperationError
        >
      }
    | undefined
  let durationMs: number | undefined
  if (recording !== undefined) {
    const finishTimeline = yield* SharedEffect.make(
      Effect.gen(function* () {
        const timeline = yield* ui.finishRecording()
        if (timeline !== recording.timeline)
          return yield* Effect.fail(
            error(
              "recording.finish",
              `OpenCode returned an unexpected recording path: ${timeline}`,
            ),
          )
        return timeline
      }),
    )
    const exportFinishedRecording = yield* SharedEffect.make(
      Effect.flatMap(finishTimeline, (timeline) =>
        Effect.tryPromise({
          try: async (signal) => {
            const result = await finalizeRecording(timeline, recording, { signal, pointerOverlay: options.pointerOverlay })
            durationMs = result.durationMs
            return result
          },
          catch: (cause) => error("recording.export", cause),
        }),
      ),
    )
    managedRecording = {
      finishTimeline,
      exportRecording: exportFinishedRecording,
    }
    yield* Effect.addFinalizer(() =>
      finishTimeline.pipe(
        Effect.asVoid,
        Effect.catchCause((cause) =>
          Effect.logError("OpenCode TUI recording finalization failed", cause),
        ),
      ),
    )
  }

  const publicRecording: Recording =
    recording === undefined
      ? { mark: () => Effect.void }
      : {
          mark: (label: string) =>
            Effect.tryPromise({
              try: () => appendMark(recording.timeline, label),
              catch: (cause) => error("recording.mark", cause),
            }),
        }
  return {
    ui,
    recording: publicRecording,
    ...(recording === undefined || managedRecording === undefined
      ? {}
      : {
          _recording: {
            path: recording.video,
            timeline: recording.timeline,
            get durationMs() {
              return durationMs
            },
            finish: () => managedRecording.exportRecording,
          },
        }),
    compatibility: connection.compatibility,
    _exitCode: launched.process.exitCode.pipe(
      Effect.mapError((cause) => error("tui.exit", cause)),
    ),
    _stderrTail: launched.process.stderrTail,
  } satisfies ManagedTui
})

export type TuiLaunchError =
  | OpenCodeDriverError
  | SimulationConnector.SimulationCompatibilityError
  | OpenCodeUi.OperationError
  | OpenCodeUi.UiPredicateError
  | OpenCodeUi.UiWaitOptionsError

export * as OpenCodeTui from "./client.js"
