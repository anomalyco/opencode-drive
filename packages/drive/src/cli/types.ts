import type { Frontend, Image, Terminal } from "../client/protocol.js"

export interface DriveCommand {
  readonly operation:
    | Exclude<Frontend.Request["method"], "simulation.handshake">
    | Terminal.Request["method"]
    | Image.Request["method"]
    | "ui.screenshot"
  readonly value?: string
}

export interface StartOptions {
  readonly kind: "start"
  readonly name: string
  readonly daemon: boolean
  readonly script?: string
  readonly visible: boolean
  readonly record: boolean
  readonly keypressOverlay: boolean
  readonly pointerOverlay?: boolean
  readonly dev?: string
  /** A gui-rune script's Rune: an `opencode-desktop` executable or a rune-desktop checkout. */
  readonly rune?: string
  readonly command: ReadonlyArray<string>
}

export interface SendOptions {
  readonly kind: "send"
  readonly name?: string
  readonly commands: ReadonlyArray<DriveCommand>
}

export type CliOptions = StartOptions | SendOptions
