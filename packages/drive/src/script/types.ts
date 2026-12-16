import type * as Effect from "effect/Effect"
import type * as Tool from "../tool/index.js"
import type * as OpenCodeUi from "../driver/ui.js"
import type * as OpenCodeTui from "../driver/client.js"
import type * as OpenCodeGui from "../driver/gui.js"
import type * as OpenCodeRune from "../driver/rune.js"
import type { Llm } from "../driver/llm.js"
import type { Options as LlmOptions } from "../driver/llm-controller.js"
import type { Network } from "../driver/network.js"
import type * as OpenCodeServer from "../driver/server.js"
import type * as OpenCodeSdk from "../driver/opencode.js"
import type {
  OpenCodeConfig,
  OpenCodeTuiConfig,
  Project,
  ProjectFileSystem,
  Setup,
} from "../project.js"
export type * from "../project.js"
export type ScriptServerLaunchError = Effect.Error<
  ReturnType<OpenCodeServer.Server["launch"]>
>
export type ScriptServerKillError = Effect.Error<
  ReturnType<OpenCodeServer.Server["kill"]>
>

export interface ScriptServer {
  /** Launches the one shared OpenCode server for this script. */
  launch(): Effect.Effect<OpenCodeSdk.OpenCode, ScriptServerLaunchError>
  /** Stops the shared server. It may be launched again afterward. */
  kill(): Effect.Effect<void, ScriptServerKillError>
}

export interface ScriptContext {
  /** Generated SDK client connected to this script's private OpenCode service. */
  readonly opencode: OpenCodeSdk.OpenCode
  readonly fs: ProjectFileSystem
  readonly tui: OpenCodeTui.Tui
  /** Convenience alias for the primary TUI's UI. */
  readonly ui: OpenCodeUi.TerminalUi
  /** OpenCode Desktop, available when the script sets `launch: "gui"`. */
  readonly gui: undefined
  readonly tuis: OpenCodeTui.Tuis
  readonly server: ScriptServer
  readonly llm: Llm
  /** Chaos network controls. Operations require the script's network option. */
  readonly network: Network
  /** Runtime controls for tools declared by name on the script. */
  readonly tools: Tool.Controls
  readonly artifacts: string
  /** The isolated project directory OpenCode runs in. */
  readonly directory: string
  /**
   * Variables that point another process, such as `opencode run` or an SDK
   * client using service discovery, at this script's isolated OpenCode.
   * Spread them over `process.env` when spawning.
   */
  readonly environment: Readonly<Record<string, string>>
}

export interface GuiScriptContext extends Omit<ScriptContext, "tui" | "ui" | "gui"> {
  readonly tui: undefined
  readonly ui: undefined
  /** Playwright page for the OpenCode Desktop window. */
  readonly gui: OpenCodeGui.Gui
}

export interface RuneScriptContext extends Omit<ScriptContext, "tui" | "ui" | "gui"> {
  readonly tui: undefined
  /** The Rune desktop app's simulation UI, an image surface. Coordinates and sizes are points, not cells. */
  readonly ui: OpenCodeUi.ImageUi
  readonly gui: undefined
}

export interface ManualScriptContext extends Omit<ScriptContext, "opencode" | "tui" | "ui"> {
  readonly tui: null
  readonly ui: null
}

export type ScriptRun = (context: ScriptContext) => Effect.Effect<void, unknown>
export type GuiScriptRun = (context: GuiScriptContext) => Effect.Effect<void, unknown>
export type RuneScriptRun = (context: RuneScriptContext) => Effect.Effect<void, unknown>
export type ManualScriptRun = (
  context: ManualScriptContext,
) => Effect.Effect<void, unknown>

export interface AutomaticScriptDefinition {
  /** Declares the isolated project OpenCode runs against. */
  readonly project?: Project
  /** OpenCode configuration merged over project fixture configuration. */
  readonly config?: OpenCodeConfig
  /** OpenCode TUI configuration merged over project fixture configuration. */
  readonly tuiConfig?: OpenCodeTuiConfig
  /** Runs once before OpenCode starts. */
  readonly setup?: Setup
  /** Declares runtime-controlled tool names or fixed replacements before OpenCode starts. */
  readonly tools?: Tool.Configuration
  /** Selects the OpenCode checkout or command to launch. */
  readonly opencode?: OpenCodeServer.Target
  /** Routes every launched TUI through a controllable chaos network proxy. */
  readonly network?: boolean
  /** Simulated LLM timeouts, e.g. a longer settlementTimeout for hang scenarios. */
  readonly llm?: LlmOptions
  /** Configures the automatically launched primary TUI. */
  readonly tui?: OpenCodeTui.TuiOptions
  /** Runs after the UI and LLM connections are ready, and again after restart. */
  readonly run: ScriptRun
}

export interface ManualScriptDefinition {
  /** The server and every TUI are launched explicitly by the script. */
  readonly launch: "manual"
  /** Declares the isolated project OpenCode runs against. */
  readonly project?: Project
  /** OpenCode configuration merged over project fixture configuration. */
  readonly config?: OpenCodeConfig
  /** OpenCode TUI configuration merged over project fixture configuration. */
  readonly tuiConfig?: OpenCodeTuiConfig
  /** Runs once before OpenCode starts. */
  readonly setup?: Setup
  /** Declares runtime-controlled tool names or fixed replacements before OpenCode starts. */
  readonly tools?: Tool.Configuration
  /** Selects the OpenCode checkout or command to launch. */
  readonly opencode?: OpenCodeServer.Target
  /** Routes every launched TUI through a controllable chaos network proxy. */
  readonly network?: boolean
  /** Simulated LLM timeouts, e.g. a longer settlementTimeout for hang scenarios. */
  readonly llm?: LlmOptions
  /** Defaults for TUIs launched by the script. */
  readonly tui?: OpenCodeTui.TuiOptions
  /** Runs after the shared service and LLM connection are ready. */
  readonly run: ManualScriptRun
}

export interface GuiScriptDefinition extends Omit<ManualScriptDefinition, "launch" | "run"> {
  /** The server and OpenCode Desktop are launched automatically. */
  readonly launch: "gui"
  /** Selects and configures the Desktop app. */
  readonly gui?: OpenCodeGui.GuiOptions
  /** Runs after Desktop is connected to the shared service. */
  readonly run: GuiScriptRun
}

export interface RuneScriptDefinition extends Omit<ManualScriptDefinition, "launch" | "run"> {
  /** The server and the Rune desktop app (`anomalyco/rune-desktop`) are launched automatically, headless. */
  readonly launch: "gui-rune"
  /** Selects and configures the Rune app. */
  readonly rune?: OpenCodeRune.RuneOptions
  /** Runs after Rune is connected to the shared service with a new session's composer focused. */
  readonly run: RuneScriptRun
}

export type ScriptDefinitionInput =
  | AutomaticScriptDefinition
  | GuiScriptDefinition
  | RuneScriptDefinition
  | ManualScriptDefinition

export type ScriptDefinition = ScriptDefinitionInput & {
  readonly kind: "opencode-drive/script"
}
