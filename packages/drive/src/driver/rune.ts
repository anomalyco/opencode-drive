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
import * as OpenCodeUi from "./ui.js"

/** Lavapipe, Mesa's CPU Vulkan driver: deterministic pixels with no GPU or display. */
const LAVAPIPE = "/usr/share/vulkan/icd.d/lvp_icd.json"

export interface RuneOptions {
  /** A built `opencode-desktop` executable from `anomalyco/rune-desktop`. */
  readonly binary?: string
  /**
   * A `rune-desktop` checkout: Drive builds `opencode-desktop` there (`cargo build`, niced)
   * and runs that build. Ignored when `binary` is set. Defaults to `$OPENCODE_DRIVE_RUNE`
   * (a binary or a checkout).
   */
  readonly dev?: string
  /** Rune draws offscreen, with no window. The only mode this version supports. */
  readonly headless?: true
  /** The window's size in points. Defaults to 1280 by 800. */
  readonly viewport?: { readonly width: number; readonly height: number }
  /** Device pixels per point. Defaults to 2. */
  readonly scale?: number
  /** The system appearance Rune draws in. Defaults to dark. */
  readonly theme?: "dark" | "light"
  /** Additional environment variables for Rune. */
  readonly env?: Readonly<Record<string, string>>
  /** Startup deadline in milliseconds, including a `dev` build. Defaults to 15 minutes with `dev`, else 2. */
  readonly timeout?: number
}

export class RuneLaunchError extends Schema.TaggedError<RuneLaunchError>()(
  "RuneLaunchError",
  {
    operation: Schema.String,
    message: Schema.String,
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {}

export interface LaunchedRune {
  /** The Rune app's simulation UI: coordinates and sizes in points. */
  readonly ui: OpenCodeUi.ImageUi
  /** Fails if Rune exits while the script is running. */
  readonly failure: Effect.Effect<never, RuneLaunchError>
}

/** Launches the Rune desktop app headless against the instance's running service. */
export const launch = Effect.fn("OpenCodeRune.launch")(function* (
  instance: OpenCodeInstance.Instance,
  options: RuneOptions = {},
) {
  if (options.headless === false as boolean)
    return yield* new RuneLaunchError({ operation: "options", message: "gui-rune runs Rune headless only" })
  const target = options.binary ?? options.dev ?? process.env.OPENCODE_DRIVE_RUNE
  if (target === undefined)
    return yield* new RuneLaunchError({
      operation: "command",
      message: "gui-rune needs rune.binary, rune.dev, --rune, or OPENCODE_DRIVE_RUNE",
    })
  const checkout = options.binary === undefined && isDirectory(target)
  const timeout = options.timeout ?? (checkout ? 900_000 : 120_000)
  const deadline = Date.now() + timeout
  const binary = checkout ? yield* build(resolve(target), instance.logs) : resolve(target)
  const env = instance.environment
  const registration = yield* Effect.promise(() => discoverRegistration(env.XDG_STATE_HOME ?? join(instance.artifacts, "home", ".local", "state")))
  if (registration === undefined)
    return yield* new RuneLaunchError({ operation: "server", message: "the OpenCode service registration was not found" })
  const port = yield* freePort.pipe(Effect.mapError((cause) => error("port", cause)))
  const endpoint = `ws://127.0.0.1:${port}`
  const name = `${instance.artifacts.split("/").at(-1)?.slice(0, 36) ?? "drive"}-rune-${crypto.randomUUID().slice(0, 8)}`
  const media = yield* instance.media
  const registry = env.DRIVE_REGISTRY_DIR ?? join(instance.artifacts, "drive")
  const viewport = options.viewport ?? { width: 1280, height: 800 }
  yield* Effect.tryPromise({
    try: async () => {
      await mkdir(registry, { recursive: true })
      await Bun.write(join(registry, `${name}.json`), `${JSON.stringify({
        endpoints: { ui: endpoint, backend: instance.endpoints.backend },
        media,
        viewport: { cols: viewport.width, rows: viewport.height },
        display: { scale: options.scale ?? 2, theme: options.theme ?? "dark" },
      }, undefined, 2)}\n`)
    },
    catch: (cause) => error("manifest", cause),
  })
  const logs = { stdout: join(instance.logs, "rune.stdout.log"), stderr: join(instance.logs, "rune.stderr.log") }
  const child = yield* Effect.acquireRelease(
    Effect.try({
      try: () =>
        Bun.spawn([binary, "--server", registration.url, "--directory", instance.directory], {
          cwd: instance.directory,
          env: {
            ...process.env,
            ...env,
            ...(process.platform === "linux" && process.env.VK_ICD_FILENAMES === undefined && existsSync(LAVAPIPE)
              ? { VK_ICD_FILENAMES: LAVAPIPE }
              : {}),
            OPENCODE_DRIVE: name,
            OPENCODE_DRIVE_MEDIA_DIR: media,
            ...(registration.password === undefined ? {} : { OPENCODE_SERVER_PASSWORD: registration.password }),
            RUNE_DIRS_ROOT: join(instance.artifacts, "rune"),
            ...options.env,
          },
          stdin: "ignore",
          stdout: Bun.file(logs.stdout),
          stderr: Bun.file(logs.stderr),
          detached: true,
        }),
      catch: (cause) => error("spawn", cause),
    }),
    (child) => Effect.promise(() => terminate(child)),
  )
  const exited = Effect.promise(async () => {
    const status = await child.exited
    const stderr = await Bun.file(logs.stderr).text().catch(() => "")
    return error("exit", new Error(`Rune exited with status ${status}\n\n${stderr.slice(-4000)}`))
  }).pipe(Effect.flatMap(Effect.fail))
  yield* waitForSocket(endpoint, deadline).pipe(Effect.raceFirst(exited))
  const connection = yield* SimulationConnector.ui(endpoint, { surface: "image" }).pipe(
    Effect.mapError((cause) => error("connect", cause)),
    Effect.raceFirst(exited),
  )
  const ui = OpenCodeUi.makeImage(connection, { screenshotDirectory: media })
  // Connected to Drive's server, in a new session of Drive's project with its composer focused.
  yield* ui.waitFor((state) => state.focused.editor, { timeout: Math.max(1, deadline - Date.now()), interval: 100 }).pipe(
    Effect.mapError((cause) => error("ready", cause)),
    Effect.raceFirst(exited),
  )
  return { ui, failure: exited } satisfies LaunchedRune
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

/** Builds `opencode-desktop` in a rune-desktop checkout and returns the built executable. */
const build = (checkout: string, logs: string) =>
  Effect.tryPromise({
    try: async () => {
      const log = join(logs, "rune.build.log")
      const command = ["nice", "-n", "10", "cargo", "build", "-p", "opencode-desktop", "--message-format=json-render-diagnostics"]
      const child = Bun.spawn(command, { cwd: checkout, stdout: "pipe", stderr: Bun.file(log) })
      const output = await new Response(child.stdout).text()
      if ((await child.exited) !== 0) throw new Error(`cargo build failed in ${checkout}; see ${log}`)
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
    },
    catch: (cause) => error("build", cause),
  })

const waitForSocket = (url: string, deadline: number) =>
  Effect.tryPromise({
    try: async (signal) => {
      for (;;) {
        signal.throwIfAborted()
        const opened = await new Promise<boolean>((resolve) => {
          const socket = new WebSocket(url)
          socket.addEventListener("open", () => {
            socket.close()
            resolve(true)
          })
          socket.addEventListener("error", () => resolve(false))
        })
        if (opened) return
        if (Date.now() >= deadline) throw new Error(`timed out waiting for Rune's drive endpoint ${url}`)
        await Bun.sleep(100)
      }
    },
    catch: (cause) => error("connect", cause),
  })

async function terminate(child: Bun.Subprocess) {
  if (child.exitCode !== null || child.signalCode !== null) return
  const signal = (name: NodeJS.Signals) => {
    try {
      process.kill(-child.pid, name)
    } catch {}
  }
  signal("SIGTERM")
  await Promise.race([child.exited, Bun.sleep(5_000)])
  if (child.exitCode === null && child.signalCode === null) signal("SIGKILL")
}

function error(operation: string, cause: unknown) {
  return new RuneLaunchError({
    operation,
    message: cause instanceof Error ? cause.message : String(cause),
    cause,
  })
}

export * as OpenCodeRune from "./rune.js"
