import { existsSync, statSync } from "node:fs"
import { mkdir } from "node:fs/promises"
import { join, resolve } from "node:path"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { discoverRegistration } from "../instance/discovery.js"
import { freePort } from "../instance/readiness.js"
import type * as OpenCodeInstance from "../instance/runtime.js"
import * as SimulationConnector from "../simulation/connector.js"
import * as SharedEffect from "./shared.js"
import * as OpenCodeUi from "./ui.js"

/** Lavapipe, Mesa's CPU Vulkan driver: deterministic pixels with no GPU or display. */
const LAVAPIPE = "/usr/share/vulkan/icd.d/lvp_icd.json"

export interface RuneOptions {
  /** Names this launch's directory under `<artifacts>/hosts/<id>/`. Defaults to `gui`. */
  readonly id?: string
  /** A built `opencode-desktop` executable from `anomalyco/rune-desktop`. */
  readonly binary?: string
  /**
   * A `rune-desktop` checkout: Drive builds `opencode-desktop` there (`cargo build`, niced)
   * and runs that build. Ignored when `binary` is set.
   */
  readonly checkout?: string
  /** The window's size in points. Defaults to 1280 by 800. */
  readonly viewport?: { readonly width: number; readonly height: number }
  /** Device pixels per point. Defaults to 2. */
  readonly scale?: number
  /** The system appearance Rune draws in. Defaults to dark. */
  readonly theme?: "dark" | "light"
  /** Additional environment variables for Rune. */
  readonly env?: Readonly<Record<string, string>>
  /** Startup deadline in milliseconds, including a checkout build. Defaults to 15 minutes with a checkout, else 2. */
  readonly timeout?: number
  /** How to treat an endpoint that cannot negotiate the image UI protocol. Defaults to `preferred`. */
  readonly compatibility?: SimulationConnector.CompatibilityPolicy
  /** Ask Rune to record native video and finish it through `ui.recording.finish`. */
  readonly recording?: boolean
}

/** Native Rune recordings use 30 fps. */
export const RuneRecordingFps = 30

export type LaunchOptions = RuneOptions

export class RuneLaunchError extends Schema.TaggedError<RuneLaunchError>()(
  "RuneLaunchError",
  {
    operation: Schema.String,
    message: Schema.String,
    cause: Schema.optionalKey(Schema.Defect()),
    exitCode: Schema.optionalKey(Schema.Number),
  },
) {}

export interface LaunchedRune {
  /** The Rune app's simulation UI: coordinates and sizes in points. */
  readonly ui: OpenCodeUi.ImageUi
  /** Fails if Rune exits while it is open. */
  readonly failure: Effect.Effect<never, RuneLaunchError>
  /** The endpoint compatibility observed while connecting to Rune's UI. */
  readonly compatibility: SimulationConnector.EndpointCompatibility
  /** Stops Rune and its helpers; an expected exit does not fail `failure`. */
  readonly stop: Effect.Effect<void>
  /**
   * Rune's native video recording, present only when recording was requested and
   * the connected endpoint negotiated `ui.recording.finish`. Older Rune builds
   * that do not advertise it leave this undefined so gui() can fall back to
   * screenshot observations instead of failing boot.
   */
  readonly _recording?: {
    readonly path: string
    readonly mime: "video/mp4"
    /** Finishes the recording while Rune is alive and returns the encoded MP4 path and duration. */
    readonly finish: () => Effect.Effect<OpenCodeUi.FinishRecordingResult, OpenCodeUi.OperationError>
  }
}

/**
 * The executable `launch` runs: `binary`, else `checkout`; a directory is a
 * checkout to build. Targets come only from script options.
 */
export const resolveTarget = (
  options: Pick<RuneOptions, "binary" | "checkout">,
): { readonly _tag: "Checkout"; readonly path: string } | { readonly _tag: "Binary"; readonly path: string } | undefined => {
  const target = options.binary ?? options.checkout
  if (target === undefined) return undefined
  return options.binary === undefined && isDirectory(target)
    ? { _tag: "Checkout", path: resolve(target) }
    : { _tag: "Binary", path: resolve(target) }
}

/**
 * Writes the drive manifest Rune reads (`$DRIVE_REGISTRY_DIR/<name>.json`): Rune serves
 * `endpoints.ui`, draws `viewport` points at `display.scale`, and saves screenshots under `media`.
 */
export const writeManifest = (registry: string, name: string, manifest: {
  readonly endpoints: OpenCodeInstance.Instance["endpoints"]
  readonly media: string
  readonly viewport?: RuneOptions["viewport"]
  readonly scale?: number
  readonly theme?: RuneOptions["theme"]
  readonly recording?: { readonly video: string; readonly fps: number }
}) =>
  Effect.tryPromise({
    try: async () => {
      await mkdir(registry, { recursive: true })
      const viewport = manifest.viewport ?? { width: 1280, height: 800 }
      const path = join(registry, `${name}.json`)
      await Bun.write(path, `${JSON.stringify({
        endpoints: manifest.endpoints,
        media: manifest.media,
        viewport: { cols: viewport.width, rows: viewport.height },
        display: { scale: manifest.scale ?? 2, theme: manifest.theme ?? "dark" },
        ...(manifest.recording === undefined ? {} : { recording: manifest.recording }),
      }, undefined, 2)}\n`)
      return path
    },
    catch: (cause) => error("manifest", cause),
  })

/** Where one Rune launch keeps its endpoint, manifest, logs and directories. */
export interface RuneLaunchLayout {
  readonly id: string
  readonly name: string
  /** `<artifacts>/hosts/<id>/`, shared by everything this launch writes. */
  readonly directory: string
  readonly logsDirectory: string
  readonly stdout: string
  readonly stderr: string
  readonly registry: string
  readonly manifest: string
  readonly runeDirsRoot: string
  readonly endpoint: string
  readonly endpoints: { readonly ui: string; readonly backend: string }
  readonly media: string
  readonly recording?: { readonly video: string; readonly fps: number }
}

const launchPaths = (
  instance: OpenCodeInstance.Instance,
  options: Pick<RuneOptions, "id"> = {},
) =>
  Effect.gen(function* () {
    const id = options.id ?? "gui"
    if (id === "" || id === "." || id === ".." || id.includes("/") || id.includes("\\"))
      return yield* new RuneLaunchError({
        operation: "allocate",
        message: `invalid Rune host id: ${JSON.stringify(id)}`,
      })
    const directory = join(instance.artifacts, "hosts", id)
    const logsDirectory = join(directory, "logs")
    const registry = join(directory, "drive")
    return {
      id,
      directory,
      logsDirectory,
      stdout: join(logsDirectory, "rune.stdout.log"),
      stderr: join(logsDirectory, "rune.stderr.log"),
      registry,
      runeDirsRoot: join(directory, "rune"),
    }
  })

/** Allocates a free UI endpoint and writes the per-host launch manifest under `<artifacts>/hosts/<id>/`. */
export const allocate = Effect.fn("OpenCodeRune.allocate")(function* (
  instance: OpenCodeInstance.Instance,
  options: Pick<RuneOptions, "id" | "viewport" | "scale" | "theme" | "recording"> = {},
) {
  const paths = yield* launchPaths(instance, options)
  const port = yield* freePort.pipe(Effect.mapError((cause) => error("port", cause)))
  const endpoint = `ws://127.0.0.1:${port}`
  const endpoints = { ui: endpoint, backend: instance.endpoints.backend }
  const name = `rune-${crypto.randomUUID()}`
  const media = yield* instance.media
  let recording: RuneLaunchLayout["recording"]
  if (options.recording === true) {
    const video = instance.recordingPath === undefined
      ? join(media, `recording-${paths.id}.mp4`)
      : yield* instance.recordingPath(paths.id).pipe(
          Effect.mapError((cause) => error("recording", cause)),
        )
    recording = { video, fps: RuneRecordingFps }
  }
  const manifest = yield* writeManifest(paths.registry, name, {
    endpoints,
    media,
    viewport: options.viewport,
    scale: options.scale,
    theme: options.theme,
    ...(recording === undefined ? {} : { recording }),
  })
  return {
    ...paths,
    name,
    manifest,
    endpoint,
    endpoints,
    media,
    ...(recording === undefined ? {} : { recording }),
  } satisfies RuneLaunchLayout
})

/** Launches the Rune desktop app headless against the instance's running service. */
export const launch = Effect.fn("OpenCodeRune.launch")(function* (
  instance: OpenCodeInstance.Instance,
  options: RuneOptions = {},
) {
  const target = resolveTarget(options)
  if (target === undefined)
    return yield* new RuneLaunchError({
      operation: "command",
      message: "gui() requires binary or checkout",
    })
  const timeout = options.timeout ?? (target._tag === "Checkout" ? 900_000 : 120_000)
  const deadline = Date.now() + timeout
  const paths = yield* launchPaths(instance, options)
  yield* Effect.tryPromise({
    try: () => mkdir(paths.logsDirectory, { recursive: true }),
    catch: (cause) => error("logs", cause),
  })
  const binary = target._tag === "Checkout" ? yield* build(target.path, paths.logsDirectory, deadline) : target.path
  const env = instance.environment
  const registration = yield* Effect.promise(() => discoverRegistration(env.XDG_STATE_HOME ?? join(instance.artifacts, "home", ".local", "state")))
  if (registration === undefined)
    return yield* new RuneLaunchError({ operation: "server", message: "the OpenCode service registration was not found" })
  // Allocate the UI endpoint and write the manifest only once the build and service
  // registration are ready, so a long build never reserves an endpoint that could go stale.
  const layout = yield* allocate(instance, options)
  const endpoint = layout.endpoint
  const name = layout.name
  const media = layout.media
  const model = yield* Effect.promise(() => configuredModel(instance.directory))
  const logs = { stdout: layout.stdout, stderr: layout.stderr }
  // Through the chaos proxy when the script enables the network option, as TUIs connect.
  const server = instance.network?.url ?? registration.url
  let stopping = false
  const child = yield* Effect.acquireRelease(
    Effect.try({
      try: () =>
        Bun.spawn([binary, "--server", server, "--directory", instance.directory], {
          cwd: instance.directory,
          env: {
            ...process.env,
            ...env,
            ...(process.platform === "linux" && process.env.VK_ICD_FILENAMES === undefined && existsSync(LAVAPIPE)
              ? { VK_ICD_FILENAMES: LAVAPIPE }
              : {}),
            // After the script's variables, so they can't point Rune outside the run's isolation.
            ...options.env,
            OPENCODE_DRIVE: name,
            OPENCODE_DRIVE_MEDIA_DIR: media,
            DRIVE_REGISTRY_DIR: layout.registry,
            ...(registration.password === undefined ? {} : { OPENCODE_SERVER_PASSWORD: registration.password }),
            RUNE_DIRS_ROOT: layout.runeDirsRoot,
          },
          stdin: "ignore",
          stdout: Bun.file(logs.stdout),
          stderr: Bun.file(logs.stderr),
          detached: true,
        }),
      catch: (cause) => error("spawn", cause),
    }),
    (child) =>
      Effect.sync(() => {
        stopping = true
      }).pipe(Effect.andThen(Effect.promise(() => terminate(child)))),
  )
  const stop = Effect.gen(function* () {
    stopping = true
    if (recording !== undefined)
      yield* recording.pipe(
        Effect.asVoid,
        Effect.catchCause((cause) =>
          Effect.logError("Rune recording finalization failed", cause),
        ),
      )
    yield* Effect.promise(() => terminate(child))
  })
  const exited = Effect.promise(async () => {
    const status = await child.exited
    const stderr = await Bun.file(logs.stderr).text().catch(() => "")
    return { status, stderr }
  }).pipe(
    Effect.flatMap(({ status, stderr }) =>
      stopping
        ? Effect.never
        : Effect.fail(error("exit", new Error(`Rune exited with status ${status}\n\n${stderr.slice(-4000)}`), status)),
    ),
  )
  yield* waitForSocket(endpoint, deadline).pipe(Effect.raceFirst(exited))
  const connection = yield* SimulationConnector.ui(endpoint, {
    surface: "image",
    connectTimeout: Math.max(1, deadline - Date.now()),
    ...(options.compatibility === undefined ? {} : { compatibility: options.compatibility }),
    ...(layout.recording === undefined
      ? {}
      : { optionalCapabilities: ["ui.recording.finish" as const] }),
  }).pipe(
    Effect.mapError((cause) => error("connect", cause)),
    Effect.raceFirst(exited),
  )
  const ui = OpenCodeUi.makeImage(connection, { screenshotDirectory: media })
  const recording = layout.recording !== undefined &&
      SimulationConnector.supportsCapability(connection.compatibility, "ui.recording.finish")
    ? yield* SharedEffect.make(ui.finishRecording())
    : undefined
  // LIFO: runs before the connection and process finalizers terminate Rune, so
  // scope teardown never SIGTERMs Rune before ui.recording.finish is sent.
  if (recording !== undefined)
    yield* Effect.addFinalizer(() =>
      recording.pipe(
        Effect.asVoid,
        Effect.catchCause((cause) =>
          Effect.logError("Rune recording finalization failed", cause),
        ),
      ),
    )
  // Connected to Drive's server, in a new session of Drive's project with its composer focused,
  // and the configured model's provider and name resolved from the server's catalog, so the first
  // frame a script captures doesn't depend on how fast the catalog arrived.
  yield* ui.waitFor(
    (state) => !state.focused.editor
      ? Effect.succeed(false)
      : model === undefined
        ? Effect.succeed(true)
        : ui.snapshot().pipe(Effect.map((snapshot) => modelShown(snapshot.nodes, model))),
    { timeout: Math.max(1, deadline - Date.now()), interval: 100 },
  ).pipe(
    Effect.mapError((cause) => error("ready", cause)),
    Effect.raceFirst(exited),
  )
  return {
    ui,
    failure: exited,
    compatibility: connection.compatibility,
    stop,
    ...(layout.recording === undefined || recording === undefined
      ? {}
      : {
          _recording: {
            path: layout.recording.video,
            mime: "video/mp4" as const,
            finish: () => recording,
          },
        }),
  } satisfies LaunchedRune
})

function isDirectory(path: string) {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

const decodeArtifact = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({
  reason: Schema.String,
  executable: Schema.optional(Schema.NullOr(Schema.String)),
  target: Schema.optional(Schema.Struct({ name: Schema.String })),
})))

/** Builds `opencode-desktop` in a rune-desktop checkout by `deadline` and returns the built executable. */
export const build = (checkout: string, logs: string, deadline: number) => {
  const log = join(logs, "rune.build.log")
  const cargo = ["cargo", "build", "-p", "opencode-desktop", "--message-format=json-render-diagnostics"]
  const command = process.platform === "win32" ? cargo : ["nice", "-n", "10", ...cargo]
  return Effect.acquireUseRelease(
    // Its own process group, so a deadline or an interruption stops cargo's rustc children too.
    Effect.try({
      try: () => Bun.spawn(command, { cwd: checkout, env: process.env, stdout: "pipe", stderr: Bun.file(log), detached: true }),
      catch: (cause) => error("build", cause),
    }),
    (child) =>
      Effect.tryPromise({
        try: async (signal) => {
          let late = false
          // Stopping ends the wait for stdout even when a process cargo started still holds the pipe.
          const stopped = Promise.withResolvers<string>()
          const stop = () => {
            stopped.resolve("")
            void terminate(child)
          }
          const timer = setTimeout(() => {
            late = true
            stop()
          }, Math.max(0, deadline - Date.now()))
          signal.addEventListener("abort", stop, { once: true })
          try {
            const output = await Promise.race([new Response(child.stdout).text(), stopped.promise])
            if (signal.aborted) throw signal.reason
            if (late)
              throw new Error(`cargo build in ${checkout} did not finish before the startup deadline; see ${log}`)
            const status = await child.exited
            if (status !== 0) throw new Error(`cargo build failed in ${checkout}; see ${log}`)
            const executable = output
              .split("\n")
              .flatMap((line) => {
                const artifact = decodeArtifact(line)
                return Option.isSome(artifact) && artifact.value.reason === "compiler-artifact" &&
                  artifact.value.target?.name === "opencode-desktop" && typeof artifact.value.executable === "string"
                  ? [artifact.value.executable]
                  : []
              })
              .at(-1)
            if (executable === undefined) throw new Error(`cargo build in ${checkout} built no opencode-desktop executable`)
            return executable
          } finally {
            clearTimeout(timer)
            signal.removeEventListener("abort", stop)
          }
        },
        catch: (cause) => error("build", cause),
      }),
    (child) => Effect.promise(() => terminate(child)),
  )
}

/** The model the project's config selects, with the names Rune's model picker shows once the catalog arrives. */
export async function configuredModel(directory: string) {
  const config: unknown = await Bun.file(join(directory, ".opencode", "opencode.jsonc")).text()
    .then((text) => Bun.JSONC.parse(text))
    .catch(() => undefined)
  if (!isRecord(config) || typeof config.model !== "string") return undefined
  const [provider, ...rest] = config.model.split("/")
  const id = rest.join("/")
  if (provider === undefined || provider === "" || id === "") return undefined
  const providers = isRecord(config.providers) ? config.providers : isRecord(config.provider) ? config.provider : {}
  const entry = providers[provider]
  const models = isRecord(entry) && isRecord(entry.models) ? entry.models : {}
  const model = models[id]
  return {
    providerID: provider,
    provider: isRecord(entry) && typeof entry.name === "string" ? entry.name : undefined,
    name: isRecord(model) && typeof model.name === "string" ? model.name : undefined,
  }
}

/**
 * Whether the composer's model picker shows the model's provider and name (known ones only). Rune
 * shows no provider for OpenCode's own models (`opencode/*`), and none in its unified model picker.
 */
export function modelShown(
  nodes: ReadonlyArray<{ readonly id: string; readonly label?: string }>,
  model: { readonly providerID?: string; readonly provider?: string; readonly name?: string },
) {
  const label = (key: string) => nodes.find((node) => node.id === key || node.id.endsWith(`/${key}`))?.label
  const name = label("model-name")
  if (model.providerID === "opencode") return name !== undefined && (model.name === undefined || name === model.name)
  const provider = label("model-provider")
  return name !== undefined &&
    (provider === undefined || model.provider === undefined || provider === model.provider) &&
    (model.name === undefined || name === model.name)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** Retries until Rune's drive endpoint accepts a connection, each attempt bounded by `deadline`. */
const waitForSocket = (url: string, deadline: number): Effect.Effect<void, RuneLaunchError> =>
  Effect.suspend(() => {
    const remaining = deadline - Date.now()
    if (remaining <= 0) return Effect.fail(error("connect", new Error(`timed out waiting for Rune's drive endpoint ${url}`)))
    return probe(url).pipe(
      Effect.timeoutOrElse({ duration: remaining, orElse: () => Effect.fail(false as const) }),
      Effect.catch(() => Effect.sleep(100).pipe(Effect.andThen(waitForSocket(url, deadline)))),
    )
  })

const probe = (url: string) =>
  Effect.callback<void, false>((resume) => {
    const socket = new WebSocket(url)
    const onOpen = () => {
      cleanup()
      socket.terminate()
      resume(Effect.void)
    }
    const onError = () => {
      cleanup()
      socket.terminate()
      resume(Effect.fail(false))
    }
    const cleanup = () => {
      socket.removeEventListener("open", onOpen)
      socket.removeEventListener("error", onError)
    }
    socket.addEventListener("open", onOpen)
    socket.addEventListener("error", onError)
    return Effect.sync(() => {
      cleanup()
      socket.terminate()
    })
  })

async function terminate(child: Bun.Subprocess) {
  if (child.exitCode !== null || child.signalCode !== null) return
  if (process.platform === "win32") {
    await Bun.spawn(["taskkill", "/pid", String(child.pid), "/t", "/f"], { stdout: "ignore", stderr: "ignore" }).exited
    return
  }
  // Rune runs in its own process group (`detached`), so its helpers stop with it.
  const signal = (name: NodeJS.Signals) => {
    try {
      process.kill(-child.pid, name)
    } catch {}
  }
  signal("SIGTERM")
  await Promise.race([child.exited, Bun.sleep(5_000)])
  if (child.exitCode === null && child.signalCode === null) signal("SIGKILL")
}

function error(operation: string, cause: unknown, exitCode?: number) {
  return new RuneLaunchError({
    operation,
    message: cause instanceof Error ? cause.message : String(cause),
    cause,
    ...(exitCode === undefined ? {} : { exitCode }),
  })
}

export * as OpenCodeRune from "./rune.js"
