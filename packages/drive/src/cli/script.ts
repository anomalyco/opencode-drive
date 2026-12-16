import { rm } from "node:fs/promises"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import * as Cause from "effect/Cause"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import { toStringUnknown } from "effect/Inspectable"
import * as Schema from "effect/Schema"
import * as OpenCodeDriver from "../driver/index.js"
import type * as OpenCodeTui from "../driver/client.js"
import * as OpenCodeUi from "../driver/ui.js"
import * as OpenCodeGui from "../driver/gui.js"
import * as OpenCodeRune from "../driver/rune.js"
import * as PreparedDriver from "../driver/prepared.js"
import * as OpenCodeServer from "../driver/server.js"
import { initializeInstance } from "../instance/instance.js"
import * as OpenCodeInstance from "../instance/runtime.js"
import { configureLogFile, logError, logSuccess } from "../log.js"
import { createScriptFileSystem } from "../script/filesystem.js"
import { hasGitMetadata } from "../script/project.js"
import { Names as ToolNames } from "../tool/types.js"
import type {
  AutomaticScriptDefinition,
  GuiScriptDefinition,
  RuneScriptDefinition,
  ScriptDefinition,
} from "../script/types.js"

export const loadScript = Effect.fn("DriveCli.loadScript")((file: string) =>
  Effect.tryPromise({
    try: async () => {
      const module: unknown = await import(pathToFileURL(resolve(file)).href)
      return isRecord(module) ? { default: module.default } : {}
    },
    catch: (cause) => cause,
  }).pipe(
    Effect.flatMap((module) =>
      isScriptDefinition(module.default)
        ? Effect.succeed(module.default)
        : Effect.fail(new Error("script must default-export defineScript(...)")),
    ),
  ),
)

export const runScript = Effect.fn("DriveCli.runScript")(function* (
  script: ScriptDefinition,
  instance: OpenCodeInstance.Instance,
  onScreenshot?: (path: string) => void,
  onRecording?: (path: string) => void,
  onReady?: () => void,
) {
  const prepared = yield* PreparedDriver.make(instance, {
    visible: instance.visible,
    launch: "launch" in script ? "manual" : "automatic",
    tuiName: "default",
    tui: script.tui,
    ...(script.llm === undefined ? {} : { llm: script.llm }),
  })
  const protectGit = yield* Effect.promise(() =>
    hasGitMetadata(instance.directory),
  )
  const operationFailure = yield* Deferred.make<never, unknown>()
  // Only control-plane unresponsiveness (UiTimeoutError) aborts the run.
  // Wait deadlines (UiWaitTimeoutError) are ordinary script failures that
  // scripts may catch to branch on "did X appear in time?".
  const runUi = <A, E>(effect: Effect.Effect<A, E>) =>
    effect.pipe(
      Effect.tapError((cause) =>
        cause instanceof OpenCodeDriver.UiTimeoutError
          ? Deferred.fail(operationFailure, cause).pipe(Effect.asVoid)
          : Effect.void,
      ),
    )
  const recordings = new Set<string>()
  const reportRecording = (path: string) => {
    if (recordings.has(path)) return
    recordings.add(path)
    onRecording?.(path)
  }
  const adaptUi = <U extends OpenCodeUi.Ui>(ui: U): U => {
    // transform keeps the surface's capture, transformed, alongside the core.
    const transformed = OpenCodeUi.transform(ui, runUi)
    return {
      ...ui,
      ...transformed,
      screenshot: (name) =>
        transformed.screenshot(name).pipe(
          Effect.tap((path) =>
            Effect.sync(() => onScreenshot?.(path)),
          ),
        ),
    }
  }
  const adaptTui = (tui: OpenCodeTui.Tui): OpenCodeTui.Tui => {
    const recording = tui.recording
    return {
      ui: adaptUi(tui.ui),
      close: tui.close,
      ...(recording === undefined
        ? {}
        : {
            recording: {
              path: recording.path,
              timeline: recording.timeline,
              mark: recording.mark,
              finish: () =>
                runUi(recording.finish()).pipe(
                  Effect.tap((path) =>
                    Effect.sync(() => reportRecording(path)),
                  ),
                ),
            },
          }),
    }
  }
  const tuiOptions = (options?: OpenCodeTui.TuiOptions) => ({
    ...("launch" in script ? script.tui : undefined),
    ...options,
  })
  function launchTui(
    options?: OpenCodeTui.TuiOptions,
  ): ReturnType<OpenCodeTui.Tuis["launch"]>
  function launchTui(
    name: string,
    options?: OpenCodeTui.TuiOptions,
  ): ReturnType<OpenCodeTui.Tuis["launch"]>
  function launchTui(
    nameOrOptions?: string | OpenCodeTui.TuiOptions,
    options?: OpenCodeTui.TuiOptions,
  ) {
    const launched = typeof nameOrOptions === "string"
      ? prepared.tuis.launch(nameOrOptions, tuiOptions(options))
      : prepared.tuis.launch(tuiOptions(nameOrOptions))
    return launched.pipe(
      Effect.tap(() => Effect.sync(() => onReady?.())),
      Effect.map(adaptTui),
    )
  }
  const tuis: OpenCodeTui.Tuis = { launch: launchTui }
  const context = {
    fs: createScriptFileSystem(instance.directory, {
      git: protectGit,
    }),
    tuis,
    server: {
      launch: () => prepared.server.launch().pipe(Effect.tap(() => Effect.sync(() => onReady?.()))),
      kill: prepared.server.kill,
    },
    llm: prepared.llm,
    network: prepared.network,
    tools: prepared.tools,
    artifacts: instance.artifacts,
    directory: instance.directory,
    environment: instance.environment,
  }
  const primaryTui = prepared.primary
  const automatic = (definition: AutomaticScriptDefinition) => {
    if (primaryTui === undefined || prepared.driver === undefined)
      return Effect.fail(
        new Error("automatic script did not launch its primary TUI"),
      )
    const tui = adaptTui(primaryTui)
    return definition.run({
      ...context,
      opencode: prepared.driver.opencode,
      tui,
      ui: tui.ui,
      gui: undefined,
    })
  }
  const automaticGui = (definition: GuiScriptDefinition) =>
    Effect.gen(function* () {
      const opencode = yield* prepared.server.launch()
      const { gui, failure } = yield* OpenCodeGui.launch(instance, definition.gui)
      onReady?.()
      return yield* Effect.raceFirst(
        definition.run({ ...context, opencode, tui: undefined, ui: undefined, gui }),
        failure,
      )
    })
  const automaticRune = (definition: RuneScriptDefinition) =>
    Effect.gen(function* () {
      const opencode = yield* prepared.server.launch()
      const { ui, failure } = yield* OpenCodeRune.launch(instance, definition.rune)
      onReady?.()
      return yield* Effect.raceFirst(
        definition.run({ ...context, opencode, tui: undefined, ui: adaptUi(ui), gui: undefined }),
        failure,
      )
    })
  const execution =
    !("launch" in script)
      ? automatic(script)
      : script.launch === "gui"
        ? automaticGui(script)
        : script.launch === "gui-rune"
          ? automaticRune(script)
          : script.run({ ...context, tui: null, ui: null, gui: undefined })
  if (!Effect.isEffect(execution))
    return yield* Effect.fail(new Error("script run must return an Effect"))
  if (primaryTui !== undefined) onReady?.()
  yield* Effect.raceAllFirst([
    execution,
    Deferred.await(operationFailure),
    prepared.failure.pipe(
      Effect.catchIf(isZeroStatusTuiExit, () => Effect.void),
    ),
  ])
  const report = yield* prepared.settle()
  for (const path of report.recordings) reportRecording(path)
  return undefined
})


const runModuleFileEffect = Effect.fn("DriveCli.runModuleFile")(function* (
  file: string,
) {
  const value = yield* Effect.tryPromise({
    try: async () => {
      const module: unknown = await import(pathToFileURL(resolve(file)).href)
      return isRecord(module) ? module.default : undefined
    },
    catch: (cause) => cause,
  })
  if (isProvidedEffect(value)) {
    if (process.env.OPENCODE_DRIVE_GUI_FORCE === "1" && process.env.OPENCODE_DRIVE_GUI !== undefined)
      return yield* Effect.fail(new Error('--gui requires a script with launch: "gui-rune"'))
    yield* value
    return undefined
  }
  if (isScriptDefinition(value)) {
    const script = yield* loadScript(file)
    yield* runScriptValue(script)
    return undefined
  }
  return yield* Effect.fail(
    new Error(
      "program must default-export a fully provided Effect; script must default-export defineScript(...)",
    ),
  )
})

export const runModuleFile = (file: string) =>
  runModuleFileEffect(file).pipe(Effect.provide(NodeServices.layer))

const runScriptValue = Effect.fn("DriveCli.runScriptValue")(function* (
  script: ScriptDefinition,
) {
  const rune = isRuneScript(script)
  const guiFlag = process.env.OPENCODE_DRIVE_GUI_FORCE === "1"
    ? process.env.OPENCODE_DRIVE_GUI
    : undefined
  if (guiFlag !== undefined && guiFlag !== "" && !rune)
    return yield* Effect.fail(new Error('--gui requires a script with launch: "gui-rune"'))
  const artifacts = yield* Effect.tryPromise({
    try: () => initializeInstance(),
    catch: (cause) => cause,
  })
  configureLogFile(artifacts)
  logSuccess(`using artifacts ${artifacts}`)
  const target = OpenCodeServer.resolveTarget({}, process.env)
  const dev = target.dev
  const withRune: ScriptDefinition = rune ? applyRuneEnvironment(script, guiFlag) : script
  const desktop = "launch" in withRune && withRune.launch === "gui" && dev === undefined
    ? OpenCodeGui.packagedApp(withRune.gui)
    : undefined
  logSuccess("launching instance")
  const screenshots: string[] = []
  const result = yield* Effect.exit(
    Effect.scoped(
      Effect.gen(function* () {
        const instance = yield* OpenCodeInstance.make({
          artifacts,
          name: `script-${crypto.randomUUID().slice(0, 12)}`,
          command: desktop ? [OpenCodeGui.bundledCli(desktop)] : undefined,
          dev,
          network: withRune.network,
          reserveUi: rune,
          visible: false,
          viewport: withRune.tui?.viewport,
          project: withRune.project,
          config: withRune.config,
          tui: withRune.tuiConfig,
          setup: withRune.setup,
          tools: withRune.tools,
          log: logSuccess,
        })
        yield* runScript(
          withRune,
          instance,
          (path) => {
            screenshots.push(path)
          },
          (path) => logSuccess(`recording ${path}`),
        )
      }),
    ),
  )
  if (Exit.isFailure(result)) {
    if (Cause.hasInterruptsOnly(result.cause)) return yield* Effect.failCause(result.cause)
    const failure = Cause.squash(result.cause)
    logError(formatFailure(failure))
    return yield* Effect.fail(failure)
  }
  for (const screenshot of screenshots) console.log(screenshot)
  if (process.env.OPENCODE_DRIVE_KEEP_ARTIFACTS !== "1")
    yield* Effect.tryPromise({
      try: () => rm(artifacts, { recursive: true, force: true }),
      catch: (cause) => {
        logError(`failed to clean artifacts ${artifacts}: ${message(cause)}`)
        return cause
      },
    })
  return undefined
})

function isProvidedEffect(value: unknown): value is Effect.Effect<unknown, unknown> {
  return Effect.isEffect(value)
}

type RuneScript = RuneScriptDefinition & { readonly kind: "opencode-drive/script" }

function isRuneScript(script: ScriptDefinition): script is RuneScript {
  return "launch" in script && script.launch === "gui-rune"
}

function applyRuneEnvironment(
  script: RuneScript,
  guiFlag: string | undefined,
): RuneScript {
  const options = script.rune ?? {}
  if (guiFlag !== undefined && guiFlag !== "")
    return { ...script, rune: { ...options, binary: undefined, dev: guiFlag } }
  if (options.binary !== undefined || options.dev !== undefined) return script
  const gui = process.env.OPENCODE_DRIVE_GUI
  if (gui !== undefined && gui !== "")
    return { ...script, rune: { ...options, binary: undefined, dev: gui } }
  return script
}

function formatFailure(failure: unknown): string {
  if (!(failure instanceof Error)) return toStringUnknown(failure)
  const cause = failure.cause === undefined ? "" : formatFailure(failure.cause)
  return [failure.message || failure.name, cause].filter(Boolean).join("\nCaused by: ")
}

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

function isZeroStatusTuiExit(cause: unknown) {
  return (
    cause instanceof OpenCodeDriver.OpenCodeDriverError &&
    cause.operation === "tui.exit" &&
    cause.message.endsWith("status 0")
  )
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isScriptDefinition(value: unknown): value is ScriptDefinition {
  if (!isRecord(value)) return false
  return (
    value.kind === "opencode-drive/script" &&
    typeof value.run === "function" &&
    (value.project === undefined || isScriptProject(value.project)) &&
    (value.config === undefined || isJsonObject(value.config)) &&
    (value.tuiConfig === undefined || isJsonObject(value.tuiConfig)) &&
    (value.setup === undefined || typeof value.setup === "function") &&
    (value.tools === undefined || isToolConfiguration(value.tools)) &&
    (value.network === undefined || typeof value.network === "boolean") &&
    (value.llm === undefined || isLlmOptions(value.llm)) &&
    (value.tui === undefined || isTuiOptions(value.tui)) &&
    (value.gui === undefined || isGuiOptions(value.gui)) &&
    (value.rune === undefined || isRuneOptions(value.rune)) &&
    (!("launch" in value) || value.launch === "manual" || value.launch === "gui" || value.launch === "gui-rune")
  )
}

function isGuiOptions(value: unknown) {
  return (
    isRecord(value) &&
    (value.app === undefined || typeof value.app === "string") &&
    (value.env === undefined ||
      (isRecord(value.env) && Object.values(value.env).every((item) => typeof item === "string"))) &&
    (value.timeout === undefined || (typeof value.timeout === "number" && value.timeout > 0))
  )
}

function isRuneOptions(value: unknown) {
  if (!isRecord(value)) return false
  const positive = (item: unknown) => typeof item === "number" && Number.isFinite(item) && item > 0
  return (
    (value.binary === undefined || typeof value.binary === "string") &&
    (value.dev === undefined || typeof value.dev === "string") &&
    (value.viewport === undefined ||
      (isRecord(value.viewport) && Number.isInteger(value.viewport.width) && positive(value.viewport.width) &&
        Number.isInteger(value.viewport.height) && positive(value.viewport.height))) &&
    (value.scale === undefined || positive(value.scale)) &&
    (value.theme === undefined || value.theme === "dark" || value.theme === "light") &&
    (value.env === undefined ||
      (isRecord(value.env) && Object.values(value.env).every((item) => typeof item === "string"))) &&
    (value.timeout === undefined || positive(value.timeout))
  )
}

function isToolConfiguration(value: unknown) {
  return typeof value === "function" || Schema.is(ToolNames)(value)
}

function isLlmOptions(value: unknown) {
  if (!isRecord(value)) return false
  if (value.requestTimeout !== undefined && typeof value.requestTimeout !== "number")
    return false
  return (
    value.settlementTimeout === undefined ||
    typeof value.settlementTimeout === "number"
  )
}

function isTuiOptions(value: unknown) {
  if (!isRecord(value)) return false
  if (value.recording !== undefined && typeof value.recording !== "boolean")
    return false
  if (value.viewport === undefined) return true
  if (!isRecord(value.viewport)) return false
  return (
    typeof value.viewport.cols === "number" &&
    Number.isFinite(value.viewport.cols) &&
    typeof value.viewport.rows === "number" &&
    Number.isFinite(value.viewport.rows)
  )
}

function isJsonObject(value: unknown) {
  if (!isRecord(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function isScriptProject(value: unknown) {
  if (!isRecord(value)) return false
  if (value.git !== undefined && typeof value.git !== "boolean") return false
  if (value.files === undefined) return true
  if (!isRecord(value.files)) return false
  const prototype = Object.getPrototypeOf(value.files)
  if (prototype !== Object.prototype && prototype !== null) return false
  return Object.values(value.files).every(
    (contents) => typeof contents === "string" || contents instanceof Uint8Array,
  )
}
