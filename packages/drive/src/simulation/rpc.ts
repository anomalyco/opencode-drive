import * as Schema from "effect/Schema"
import { Rpc, RpcClientError, RpcGroup } from "effect/rpc"
import { Backend, Frontend, Handshake } from "./protocol.js"
import { Image } from "./protocol/image.js"
import { Terminal } from "./protocol/terminal.js"

export class SimulationRequestError extends Schema.TaggedError<SimulationRequestError>()(
  "SimulationRequestError",
  {
    method: Schema.String,
    code: Schema.Number,
    message: Schema.String,
    data: Schema.optionalKey(Schema.Json),
  },
) {}

export function isTransientRpcClientError(error: unknown): error is RpcClientError.RpcClientError {
  if (!(error instanceof RpcClientError.RpcClientError)) return false
  if (error.reason._tag !== "RpcClientDefect") return true
  const message = error.reason.message
  return (
    message.startsWith("cannot connect") ||
    message === "connection closed" ||
    message === "connection error" ||
    message === "connection is not open" ||
    message === "failed to send request"
  )
}

const request = <
  const Tag extends string,
  Payload extends Schema.Top | Schema.Struct.Fields = typeof Schema.Void,
  Success extends Schema.Top = typeof Schema.Void,
>(
  tag: Tag,
  options?: {
    readonly payload?: Payload
    readonly success?: Success
  },
) =>
  Rpc.make(tag, {
    ...options,
    error: SimulationRequestError,
  })

export const UiRpcs = RpcGroup.make(
  request("simulation.handshake", {
    payload: Handshake.Params,
    success: Handshake.Response,
  }),
  request("ui.state", { success: Frontend.State }),
  request("ui.snapshot", { success: Frontend.SemanticSnapshot }),
  request("ui.matches", {
    payload: Frontend.MatchesParams,
    success: Frontend.Matches,
  }),
  request("ui.type", {
    payload: Frontend.TypeParams,
    success: Frontend.State,
  }),
  request("ui.press", {
    payload: Frontend.PressParams,
    success: Frontend.State,
  }),
  request("ui.enter", { success: Frontend.State }),
  request("ui.arrow", {
    payload: Frontend.ArrowParams,
    success: Frontend.State,
  }),
  request("ui.focus", {
    payload: Frontend.FocusParams,
    success: Frontend.State,
  }),
  request("ui.click", {
    payload: Frontend.ClickParams,
    success: Frontend.State,
  }),
  request("ui.mouse", {
    payload: Frontend.MouseParams,
    success: Frontend.State,
  }),
  request("ui.resize", {
    payload: Frontend.ResizeParams,
    success: Frontend.State,
  }),
)

// Both surfaces finish a native recording through the same RPC tag: the
// terminal returns its timeline path string, the image surface returns { path }
// with Rune's already-encoded MP4.
const RecordingFinish = Schema.Union([
  Terminal.RecordingFinish,
  Image.FinishRecordingResponse,
])

export const TerminalRpcs = RpcGroup.make(
  request("ui.capture", { success: Terminal.CapturedFrame }),
  request("ui.recording.finish", { success: RecordingFinish }),
)

export const ImageRpcs = RpcGroup.make(
  request("ui.captureImage", { success: Image.CapturedFrame }),
  request(Image.FinishRecordingMethod, { success: RecordingFinish }),
)

export const BackendRpcs = RpcGroup.make(
  request("simulation.handshake", {
    payload: Handshake.Params,
    success: Handshake.Response,
  }),
  request("llm.attach", { success: Backend.Attached }),
  request("llm.pending", { success: Backend.Pending }),
  request("llm.chunk", {
    payload: Backend.ChunkParams,
    success: Backend.Ok,
  }),
  request("llm.finish", {
    payload: Backend.FinishPayload,
    success: Backend.Ok,
  }),
  request("llm.disconnect", {
    payload: Backend.DisconnectParams,
    success: Backend.Ok,
  }),
  request("tool.attach", {
    payload: Backend.ToolAttachParams,
    success: Backend.Attached,
  }),
  request("tool.update", {
    payload: Backend.ToolUpdateParams,
    success: Backend.Ok,
  }),
  request("tool.finish", {
    payload: Backend.ToolFinishParams,
    success: Backend.Ok,
  }),
  request("tool.fail", {
    payload: Backend.ToolFailParams,
    success: Backend.Ok,
  }),
)
