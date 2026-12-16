import * as Effect from "effect/Effect"
import type * as OpenCodeInstance from "../instance/runtime.js"
import type * as SimulationConnector from "../simulation/connector.js"
import { supportsUiCapability } from "../simulation/connector.js"
import type { Frontend } from "../client/protocol.js"
import { finalizeRecording } from "../recording/finalize.js"
import { appendMark } from "../recording/marks.js"
import type { PointerOverlayOptions } from "../recording/pointer.js"
import { error, type OpenCodeDriverError } from "./error.js"
import * as OpenCodeUi from "./ui.js"
import * as SharedEffect from "./shared.js"

export interface TuiOptions {
  readonly recording?: boolean
  /** Show recent semantic key presses in screenshots and exported recordings. */
  readonly keypressOverlay?: boolean
  /** Animate real mouse input in exported videos. Requires recording and a pointer-capable endpoint. */
  readonly pointerOverlay?: boolean | PointerOverlayOptions
  readonly viewport?: Frontend.ResizeParams
}

export interface Tui {
  readonly ui: OpenCodeUi.TerminalUi
  readonly recording?: Recording
  readonly close: () => Effect.Effect<void>
}

export interface Recording {
  readonly path: string
  readonly timeline: string
  /**
   * Label the current instant. Marks become footer annotations in the
   * exported video: the label shows bottom-left from its mark until the
   * next one (an empty label clears it).
   */
  readonly mark: (label: string) => Effect.Effect<void, OpenCodeDriverError>
  readonly finish: () => Effect.Effect<
    string,
    OpenCodeDriverError | OpenCodeUi.OperationError
  >
}

interface ManagedTui extends Tui {
  readonly compatibility: SimulationConnector.EndpointCompatibility
  readonly _exitCode: Effect.Effect<number, OpenCodeDriverError>
  readonly _recording?: {
    readonly finishTimeline: Effect.Effect<
      string,
      OpenCodeDriverError | OpenCodeUi.OperationError
    >
    readonly exportRecording: Effect.Effect<
      string,
      OpenCodeDriverError | OpenCodeUi.OperationError
    >
  }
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
      record: options.recording,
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
  if (options.keypressOverlay && launched.recording === undefined)
    return yield* Effect.fail(
      error("tui.launch", "keypressOverlay requires recording"),
    )
  const connection = yield* connector.ui(launched.endpoint, { compatibility, surface: "terminal" })
  if (options.pointerOverlay && launched.recording === undefined)
    return yield* Effect.fail(error("tui.launch", "pointerOverlay requires recording"))
  if (options.pointerOverlay && !supportsUiCapability(connection, "ui.recording.pointer"))
    return yield* Effect.fail(error("tui.launch", "pointerOverlay requires an OpenCode endpoint with ui.recording.pointer"))
  const ui = OpenCodeUi.make(connection, {
    screenshotDirectory: launched.media,
    ...(options.keypressOverlay && launched.recording
      ? { keypressTimeline: launched.recording.timeline }
      : {}),
  })
  yield* ui.waitFor((state) => state.focused.editor, {
    timeout: 30_000,
    interval: 50,
  })

  const recording = launched.recording
  let managedRecording: ManagedTui["_recording"]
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
          try: (signal) => finalizeRecording(timeline, recording, { signal, pointerOverlay: options.pointerOverlay }),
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

  return {
    ui,
    compatibility: connection.compatibility,
    close: () => Effect.void,
    _exitCode: launched.process.exitCode.pipe(
      Effect.mapError((cause) => error("tui.exit", cause)),
    ),
    ...(recording === undefined || managedRecording === undefined
      ? {}
      : {
          recording: {
            path: recording.video,
            timeline: recording.timeline,
            mark: (label: string) =>
              Effect.tryPromise({
                try: () => appendMark(recording.timeline, label),
                catch: (cause) => error("recording.mark", cause),
              }),
            finish: () => managedRecording.exportRecording,
          },
          _recording: managedRecording,
        }),
  } satisfies ManagedTui
})

export type TuiLaunchError =
  | OpenCodeDriverError
  | SimulationConnector.SimulationCompatibilityError
  | OpenCodeUi.OperationError
  | OpenCodeUi.UiPredicateError
  | OpenCodeUi.UiWaitOptionsError

export * as OpenCodeTui from "./client.js"
