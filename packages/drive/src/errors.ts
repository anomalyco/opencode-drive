import { RpcClientError as RpcClientErrors } from "effect/rpc"

export const RpcClientError = RpcClientErrors.RpcClientError
export type RpcClientError = RpcClientErrors.RpcClientError

export { FileSystemError } from "./project.js"

export { HostError } from "./host/types.js"
export { OpenCodeDriverError } from "./driver/error.js"
export { RuneLaunchError } from "./driver/rune.js"
export {
  LlmCallError,
  LlmControllerError,
  LlmModeError,
  LlmSettlementError,
} from "./driver/llm-controller.js"
export {
  UiCapabilityError,
  UiElementAmbiguousError,
  UiNodeAmbiguousError,
  UiPredicateError,
  UiPressError,
  UiScreenshotError,
  UiTimeoutError,
  UiWaitOptionsError,
  UiWaitTimeoutError,
} from "./driver/ui.js"
export {
  SimulationCompatibilityError,
  SimulationConnectionError,
} from "./simulation/connector.js"
export { SimulationRequestError } from "./simulation/rpc.js"
export { ReplayStoreError } from "./replay/store.js"
export { ReplayArchiveError } from "./replay/archive.js"
export {
  ControlError as ToolControlError,
  Failure as ToolFailure,
  LifecycleError as ToolLifecycleError,
} from "./tool/types.js"
