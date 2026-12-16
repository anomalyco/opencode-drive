import { RpcClientError as RpcClientErrors } from "effect/rpc"

export const RpcClientError = RpcClientErrors.RpcClientError
export type RpcClientError = RpcClientErrors.RpcClientError

export { FileSystemError } from "../project.js"

export { OpenCodeDriverError } from "../driver/error.js"
export { GuiLaunchError } from "../driver/gui.js"
export { RuneLaunchError } from "../driver/rune.js"
export { LlmCallError, LlmControllerError, LlmModeError } from "../driver/llm-controller.js"
export {
  UiCapabilityError,
  UiElementAmbiguousError,
  UiNodeAmbiguousError,
  UiPredicateError,
  UiPressError,
  UiTimeoutError,
  UiWaitOptionsError,
  UiWaitTimeoutError,
} from "../driver/ui.js"
export { SimulationCompatibilityError } from "../simulation/connector.js"
export { SimulationRequestError } from "../simulation/rpc.js"
