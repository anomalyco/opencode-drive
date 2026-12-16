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
