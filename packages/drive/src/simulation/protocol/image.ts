import * as Schema from "effect/Schema"
import { type Handshake, JsonRpc } from "../protocol.js"

/**
 * The image surface: a frontend that draws pixels (OpenCode in Rune). Coordinates and sizes in the
 * core protocol are logical points.
 */
export const Surface = "image" satisfies Handshake.Surface

export const Capabilities = [
  "ui.captureImage",
  /** Rune records its own video; `ui.recording.finish` finishes it and returns the encoded MP4 path. */
  "ui.recording.finish",
] as const satisfies ReadonlyArray<Handshake.Capability>
export type Capability = typeof Capabilities[number]

/** `ui.captureImage`: the frontend's frame as it drew it, `width` by `height` device pixels. */
export const CapturedFrame = Schema.Struct({
  format: Schema.Literal("png"),
  width: Schema.Int.check(Schema.isGreaterThan(0)),
  height: Schema.Int.check(Schema.isGreaterThan(0)),
  /** Device pixels per logical point. */
  scale: Schema.Number.check(Schema.isGreaterThan(0)),
  data: Schema.String.check(Schema.isBase64()),
})
export interface CapturedFrame extends Schema.Schema.Type<typeof CapturedFrame> {}

/** `ui.recording.finish`: finish Rune's native recording and return its encoded MP4 path. */
export const FinishRecordingMethod = "ui.recording.finish" as const
export type FinishRecordingMethod = typeof FinishRecordingMethod

/** `ui.recording.finish`: the finished, Rune-encoded MP4 path and its duration. */
export const FinishRecordingResponse = Schema.Struct({
  path: Schema.String,
  durationMs: Schema.optionalKey(Schema.Number),
})
export interface FinishRecordingResponse extends Schema.Schema.Type<typeof FinishRecordingResponse> {}

export const Request = Schema.Struct({
  ...JsonRpc.RequestFields,
  method: Schema.Literals(["ui.captureImage", FinishRecordingMethod]),
})
export type Request = Schema.Schema.Type<typeof Request>

export * as Image from "./image.js"
