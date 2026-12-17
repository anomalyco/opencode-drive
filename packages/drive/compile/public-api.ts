import * as Effect from "effect/Effect"
import { OpenCodeDriver, llm, tui } from "../src/index.js"
import type {
  Frontend,
  Project,
  ImageUi,
  TerminalUi,
  Ui,
} from "../src/index.js"

type Equal<Left, Right> =
  (<Value>() => Value extends Left ? 1 : 2) extends
  (<Value>() => Value extends Right ? 1 : 2)
    ? true
    : false

type Assert<Value extends true> = Value

export type TerminalUiExtendsCore = Assert<TerminalUi extends Ui ? true : false>
export type ImageUiExtendsCore = Assert<ImageUi extends Ui ? true : false>
export type TerminalUiHasNoImageCapture = Assert<"captureImage" extends keyof TerminalUi ? false : true>
export type ImageUiHasNoTerminalCapture = Assert<"capture" extends keyof ImageUi ? false : true>
export type CoreUiHasNoTerminalCapture = Assert<"capture" extends keyof Ui ? false : true>
export type CoreUiHasNoImageCapture = Assert<"captureImage" extends keyof Ui ? false : true>
export type ResizeIsCanonicalAction = Assert<
  Equal<
    Extract<Frontend.Action, { readonly type: "ui.resize" }>,
    {
      readonly type: "ui.resize"
      readonly cols: number
      readonly rows: number
    }
  >
>

type HasExport<Module, Name extends string> = Name extends keyof Module ? true : false

export type RootExportsUnprefixedToolErrors = Assert<
  HasExport<typeof import("../src/index.js"), "ToolFailure"> &
    HasExport<typeof import("../src/index.js"), "ToolControlError"> &
    HasExport<typeof import("../src/index.js"), "ToolLifecycleError"> &
    HasExport<typeof import("../src/index.js"), "RpcClientError">
>
export type DriverExportsCompleteErrors = Assert<
  HasExport<typeof import("../src/driver/index.js"), "FileSystemError"> &
    HasExport<typeof import("../src/driver/index.js"), "ReplayStoreError"> &
    HasExport<typeof import("../src/driver/index.js"), "ReplayArchiveError"> &
    HasExport<typeof import("../src/driver/index.js"), "RpcClientError"> &
    HasExport<typeof import("../src/driver/index.js"), "ToolFailure"> &
    HasExport<typeof import("../src/driver/index.js"), "ToolControlError"> &
    HasExport<typeof import("../src/driver/index.js"), "ToolLifecycleError">
>

export type RootErrorTypesAreExported = [
  import("../src/index.js").ToolFailure,
  import("../src/index.js").ToolControlError,
  import("../src/index.js").ToolLifecycleError,
  import("../src/index.js").RpcClientError,
]
export type DriverErrorTypesAreExported = [
  import("../src/driver/index.js").FileSystemError,
  import("../src/driver/index.js").ReplayStoreError,
  import("../src/driver/index.js").ReplayArchiveError,
  import("../src/driver/index.js").RpcClientError,
  import("../src/driver/index.js").ToolFailure,
  import("../src/driver/index.js").ToolControlError,
  import("../src/driver/index.js").ToolLifecycleError,
]

// @ts-expect-error TuiLaunchError is not exported from the root entry.
export type RemovedRootTuiLaunchError = import("../src/index.js").TuiLaunchError
// @ts-expect-error GuiInstance is not exported from the root entry.
export type RemovedRootGuiInstance = import("../src/index.js").GuiInstance
// @ts-expect-error LlmInstance is not exported from the root entry.
export type RemovedRootLlmInstance = import("../src/index.js").LlmInstance
// @ts-expect-error TuiInstance is not exported from the root entry.
export type RemovedRootTuiInstance = import("../src/index.js").TuiInstance
// @ts-expect-error ToolInstance is not exported from the root entry.
export type RemovedRootToolInstance = import("../src/index.js").ToolInstance
// @ts-expect-error BoundToolHosts is not exported from the root entry.
export type RemovedRootBoundToolHosts = import("../src/index.js").BoundToolHosts
// @ts-expect-error ToolHostCoordinator is not exported from the root entry.
export type RemovedRootToolHostCoordinator = import("../src/index.js").ToolHostCoordinator
// @ts-expect-error HostRecordingHandle is not exported from the root entry.
export type RemovedRootHostRecordingHandle = import("../src/index.js").HostRecordingHandle
// @ts-expect-error RunnerOptions is not exported from the root entry.
export type RemovedRootRunnerOptions = import("../src/index.js").RunnerOptions
// @ts-expect-error LifecycleKeys is not exported from the root entry.
export type RemovedRootLifecycleKeys = import("../src/index.js").LifecycleKeys
// @ts-expect-error TuiRecording is not exported from the root entry.
export type RemovedRootTuiRecording = import("../src/index.js").TuiRecording
// @ts-expect-error TuiLaunchError is not exported from the driver entry.
export type RemovedDriverTuiLaunchError = import("../src/driver/index.js").TuiLaunchError
// @ts-expect-error RunnerOptions is not exported from the driver entry.
export type RemovedDriverRunnerOptions = import("../src/driver/index.js").RunnerOptions

const hosts = {
  tui: tui(),
  llm: llm(),
}

export type DriverProjectIsCanonical = Assert<
  Equal<NonNullable<OpenCodeDriver.Options<typeof hosts>["project"]>, Project>
>

const program = OpenCodeDriver.use({ hosts }, ({ hosts }) =>
  hosts.tui.submit("Hello").pipe(Effect.asVoid),
)
export type HostsUseIsRunnable = Assert<
  Equal<Effect.Services<typeof program>, never>
>
