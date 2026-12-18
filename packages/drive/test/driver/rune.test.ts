import { describe, expect, it } from "@effect/vitest"
import { Effect, Exit, Fiber } from "effect"
import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import * as OpenCodeRune from "../../src/driver/rune.js"
import type * as OpenCodeInstance from "../../src/instance/runtime.js"

const temporary = Effect.acquireRelease(
  Effect.promise(() => mkdtemp(join(tmpdir(), "opencode-drive-rune-"))),
  (path) => Effect.promise(() => rm(path, { recursive: true, force: true })),
)

/** A checkout whose `cargo` (first on PATH) runs `body`, recording its pid and its child's. */
const fakeCargo = (root: string, body: string) =>
  Effect.promise(async () => {
    const bin = join(root, "bin")
    await mkdir(bin, { recursive: true })
    const cargo = join(bin, "cargo")
    await writeFile(cargo, `#!/bin/sh\necho $$ > "${root}/cargo.pid"\n${body}\n`)
    await chmod(cargo, 0o755)
    const checkout = join(root, "checkout")
    await mkdir(checkout, { recursive: true })
    return { checkout, bin }
  })

const withPath = <A, E, R>(bin: string, effect: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const previous = process.env.PATH
      process.env.PATH = `${bin}:${previous ?? ""}`
      return previous
    }),
    () => effect,
    (previous) => Effect.sync(() => {
      process.env.PATH = previous
    }),
  )

const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

const pids = (root: string) =>
  Effect.promise(async () => {
    const read = async (name: string) => Number((await Bun.file(join(root, name)).text()).trim())
    return [await read("cargo.pid"), await read("child.pid")]
  })

/** Waits until every pid has exited. */
const gone = (list: ReadonlyArray<number>) =>
  Effect.promise(async () => {
    const deadline = Date.now() + 10_000
    while (list.some(alive) && Date.now() < deadline) await Bun.sleep(50)
    return list.filter(alive)
  })

const sleeper = (root: string) => `sleep 60 &\necho $! > "${root}/child.pid"\nwait`

describe("OpenCodeRune", () => {
  it.effect("writes the drive manifest Rune serves the instance's UI endpoint from", () =>
    Effect.scoped(Effect.gen(function* () {
      const root = yield* temporary
      const endpoints = { ui: "ws://127.0.0.1:41001", backend: "ws://127.0.0.1:41002" }
      const path = yield* OpenCodeRune.writeManifest(join(root, "registry"), "rune-test", {
        endpoints,
        media: join(root, "media"),
        viewport: { width: 1024, height: 640 },
        scale: 1,
        theme: "light",
      })
      expect(path).toBe(join(root, "registry", "rune-test.json"))
      expect(yield* Effect.promise(() => Bun.file(path).json())).toEqual({
        endpoints,
        media: join(root, "media"),
        viewport: { cols: 1024, rows: 640 },
        display: { scale: 1, theme: "light" },
      })
      const defaults = yield* OpenCodeRune.writeManifest(join(root, "registry"), "rune-defaults", { endpoints, media: root })
      expect(yield* Effect.promise(() => Bun.file(defaults).json())).toMatchObject({
        viewport: { cols: 1280, rows: 800 },
        display: { scale: 2, theme: "dark" },
      })
      expect(yield* Effect.promise(() => Bun.file(defaults).json())).not.toHaveProperty("recording")
      const recording = join(root, "media", "recording-test.mp4")
      const withRecording = yield* OpenCodeRune.writeManifest(join(root, "registry"), "rune-recording", {
        endpoints,
        media: join(root, "media"),
        recording: { video: recording, fps: 30 },
      })
      expect(yield* Effect.promise(() => Bun.file(withRecording).json())).toMatchObject({
        recording: { video: recording, fps: 30 },
      })
    })))

  it.effect("runs a binary and builds a checkout", () =>
    Effect.scoped(Effect.gen(function* () {
      const root = yield* temporary
      const binary = join(root, "opencode-desktop")
      yield* Effect.promise(() => writeFile(binary, ""))
      expect(OpenCodeRune.resolveTarget({ binary })).toEqual({ _tag: "Binary", path: binary })
      expect(OpenCodeRune.resolveTarget({ checkout: root })).toEqual({ _tag: "Checkout", path: root })
      // A directory given as the binary is run as given, not built.
      expect(OpenCodeRune.resolveTarget({ binary: root })).toEqual({ _tag: "Binary", path: root })
      expect(OpenCodeRune.resolveTarget({})).toBeUndefined()
    })))

  it.effect("requires a binary or checkout", () =>
    Effect.gen(function* () {
      const failure = yield* OpenCodeRune.launch({} as OpenCodeInstance.Instance).pipe(Effect.flip)
      expect(failure).toMatchObject({
        _tag: "RuneLaunchError",
        operation: "command",
        message: "gui() requires binary or checkout",
      })
    }))

  it.effect("returns the executable a checkout's build reports", () =>
    Effect.scoped(Effect.gen(function* () {
      const root = yield* temporary
      const built = join(root, "target", "debug", "opencode-desktop")
      const artifact = JSON.stringify({ reason: "compiler-artifact", target: { name: "opencode-desktop" }, executable: built })
      const { checkout, bin } = yield* fakeCargo(root, `echo '{"reason":"build-finished","success":true}'\necho '${artifact}'`)
      const executable = yield* withPath(bin, OpenCodeRune.build(checkout, root, Date.now() + 30_000))
      expect(executable).toBe(built)
    })))

  it.effect("stops a build at the startup deadline, with its children", () =>
    Effect.scoped(Effect.gen(function* () {
      const root = yield* temporary
      const { checkout, bin } = yield* fakeCargo(root, sleeper(root))
      const started = Date.now()
      const exit = yield* withPath(bin, OpenCodeRune.build(checkout, root, Date.now() + 1_000)).pipe(Effect.exit)
      expect(Date.now() - started).toBeLessThan(8_000)
      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) expect(String(exit.cause)).toContain("did not finish before the startup deadline")
      expect(yield* gone(yield* pids(root))).toEqual([])
    })), 20_000)

  it.effect("stops a build when the launch is interrupted, with its children", () =>
    Effect.scoped(Effect.gen(function* () {
      const root = yield* temporary
      const { checkout, bin } = yield* fakeCargo(root, sleeper(root))
      const fiber = yield* withPath(bin, OpenCodeRune.build(checkout, root, Date.now() + 60_000)).pipe(Effect.forkChild)
      yield* Effect.promise(async () => {
        const deadline = Date.now() + 10_000
        while (!(await Bun.file(join(root, "child.pid")).exists()) && Date.now() < deadline) await Bun.sleep(25)
      })
      const list = yield* pids(root)
      yield* Fiber.interrupt(fiber)
      // The interruption returns once cargo has exited, not merely been signalled.
      expect(alive(list[0]!)).toBe(false)
      expect(yield* gone(list)).toEqual([])
    })), 20_000)

  it.effect("reads the configured model's names", () =>
    Effect.scoped(Effect.gen(function* () {
      const root = yield* temporary
      yield* Effect.promise(async () => {
        await mkdir(join(root, ".opencode"), { recursive: true })
        await writeFile(join(root, ".opencode", "opencode.jsonc"), JSON.stringify({
          model: "simulation/claude-opus-5-5",
          providers: { simulation: { name: "Anthropic", models: { "claude-opus-5-5": { name: "Claude Opus 5.5" } } } },
        }))
      })
      const model = yield* Effect.promise(() => OpenCodeRune.configuredModel(root))
      expect(model).toEqual({ providerID: "simulation", provider: "Anthropic", name: "Claude Opus 5.5" })
      if (model === undefined) return
      // Before the catalog arrives Rune shows the provider's id.
      expect(OpenCodeRune.modelShown([{ id: "model-provider", label: "simulation" }, { id: "model-name", label: "Claude Opus 5.5" }], model)).toBe(false)
      expect(OpenCodeRune.modelShown([{ id: "model-provider", label: "Anthropic" }, { id: "model-name", label: "Claude Opus 5.5" }], model)).toBe(true)
      expect(OpenCodeRune.modelShown([{ id: "model-provider", label: "Anthropic" }], model)).toBe(false)
      // The unified model picker shows no provider.
      expect(OpenCodeRune.modelShown([{ id: "model-name", label: "Claude Opus 5.5" }], model)).toBe(true)
      expect(yield* Effect.promise(() => OpenCodeRune.configuredModel(join(root, "missing")))).toBeUndefined()
    })))


  it.effect("allocates a per-host endpoint, manifest, logs and RUNE_DIRS_ROOT", () =>
    Effect.scoped(Effect.gen(function* () {
      const root = yield* temporary
      const artifacts = join(root, "artifacts")
      const instance = {
        artifacts,
        directory: join(root, "project"),
        endpoints: { ui: "ws://127.0.0.1:41001", backend: "ws://127.0.0.1:41002" },
        media: Effect.succeed(join(artifacts, "media")),
      } as unknown as OpenCodeInstance.Instance
      const gui = yield* OpenCodeRune.allocate(instance)
      expect(gui.directory).toBe(join(artifacts, "hosts", "gui"))
      expect(gui.manifest).toBe(join(artifacts, "hosts", "gui", "drive", `${gui.name}.json`))
      expect(gui.logsDirectory).toBe(join(artifacts, "hosts", "gui", "logs"))
      expect(gui.stdout).toBe(join(gui.logsDirectory, "rune.stdout.log"))
      expect(gui.stderr).toBe(join(gui.logsDirectory, "rune.stderr.log"))
      expect(gui.registry).toBe(join(artifacts, "hosts", "gui", "drive"))
      expect(gui.runeDirsRoot).toBe(join(artifacts, "hosts", "gui", "rune"))
      expect(gui.endpoint).toMatch(/^ws:\/\/127\.0\.0\.1:\d+$/)
      expect(gui.endpoint).not.toBe(instance.endpoints.ui)
      expect(gui.endpoints).toEqual({ ui: gui.endpoint, backend: instance.endpoints.backend })
      expect(yield* Effect.promise(() => Bun.file(gui.manifest).json())).toEqual({
        endpoints: gui.endpoints,
        media: gui.media,
        viewport: { cols: 1280, rows: 800 },
        display: { scale: 2, theme: "dark" },
      })

      const alice = yield* OpenCodeRune.allocate(instance, {
        id: "alice",
        viewport: { width: 1000, height: 700 },
        scale: 1,
        theme: "light",
      })
      expect(alice.directory).toBe(join(artifacts, "hosts", "alice"))
      expect(yield* Effect.promise(() => Bun.file(alice.manifest).json())).toMatchObject({
        endpoints: alice.endpoints,
        viewport: { cols: 1000, rows: 700 },
        display: { scale: 1, theme: "light" },
      })
      const recorded = yield* OpenCodeRune.allocate(instance, { id: "recorded", recording: true })
      expect(recorded.recording).toEqual({
        video: join(artifacts, "media", "recording-recorded.mp4"),
        fps: 30,
      })
      expect(yield* Effect.promise(() => Bun.file(recorded.manifest).json())).toMatchObject({
        recording: {
          video: join(artifacts, "media", "recording-recorded.mp4"),
          fps: 30,
        },
      })
      const aliceRecording = yield* OpenCodeRune.allocate(instance, { id: "alice", recording: true })
      expect(aliceRecording.recording?.video.endsWith("recording-alice.mp4")).toBe(true)
    })))

  it.effect("rejects host ids that escape or name no host directory", () =>
    Effect.scoped(Effect.gen(function* () {
      const root = yield* temporary
      const artifacts = join(root, "artifacts")
      const instance = {
        artifacts,
        directory: join(root, "project"),
        endpoints: { ui: "ws://127.0.0.1:41001", backend: "ws://127.0.0.1:41002" },
        media: Effect.succeed(join(artifacts, "media")),
      } as unknown as OpenCodeInstance.Instance
      for (const id of ["", ".", "..", "a/b", "a\\b"]) {
        const exit = yield* OpenCodeRune.allocate(instance, { id }).pipe(Effect.exit)
        expect(Exit.isFailure(exit), `rejects ${JSON.stringify(id)}`).toBe(true)
      }
      expect(yield* Effect.promise(() => Bun.file(join(artifacts, "hosts")).exists())).toBe(false)
    })))

  it.effect("keeps two Rune launches on separate endpoints, manifests, logs and directories", () =>
    Effect.scoped(Effect.gen(function* () {
      const root = yield* temporary
      const artifacts = join(root, "artifacts")
      const instance = {
        artifacts,
        directory: join(root, "project"),
        endpoints: { ui: "ws://127.0.0.1:41001", backend: "ws://127.0.0.1:41002" },
        media: Effect.succeed(join(artifacts, "media")),
      } as unknown as OpenCodeInstance.Instance
      const alice = yield* OpenCodeRune.allocate(instance, { id: "alice" })
      // Hold the first port so the second allocation provably picks another one.
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          Bun.serve({
            hostname: "127.0.0.1",
            port: Number(new URL(alice.endpoint).port),
            fetch: () => new Response("held"),
          }),
        ),
        (server) => Effect.promise(() => server.stop(true)),
      )
      const bob = yield* OpenCodeRune.allocate(instance, { id: "bob" })
      expect(bob.endpoint).not.toBe(alice.endpoint)
      expect(bob.directory).not.toBe(alice.directory)
      expect(bob.manifest).not.toBe(alice.manifest)
      expect(bob.logsDirectory).not.toBe(alice.logsDirectory)
      expect(bob.runeDirsRoot).not.toBe(alice.runeDirsRoot)
      expect(alice.directory).toBe(join(artifacts, "hosts", "alice"))
      expect(bob.directory).toBe(join(artifacts, "hosts", "bob"))
      const aliceManifest = yield* Effect.promise(() => Bun.file(alice.manifest).json())
      const bobManifest = yield* Effect.promise(() => Bun.file(bob.manifest).json())
      expect(aliceManifest.endpoints.ui).toBe(alice.endpoint)
      expect(bobManifest.endpoints.ui).toBe(bob.endpoint)
    })))

  it.live("allocates the Rune endpoint only after the checkout build", () =>
    Effect.scoped(Effect.gen(function* () {
      const root = yield* temporary
      const artifacts = join(root, "artifacts")
      const instance = yield* launchInstance(root, artifacts)
      const binary = yield* fakeRuneBinary(root)
      const marker = join(root, "build-started")
      const artifact = JSON.stringify({
        reason: "compiler-artifact",
        target: { name: "opencode-desktop" },
        executable: binary,
      })
      const { checkout, bin } = yield* fakeCargo(
        root,
        `echo started > "${marker}"\nsleep 0.5\necho '${artifact}'`,
      )
      const fiber = yield* withPath(
        bin,
        OpenCodeRune.launch(instance, { id: "built", checkout, timeout: 15_000 }),
      ).pipe(Effect.forkChild)
      yield* Effect.promise(async () => {
        const deadline = Date.now() + 10_000
        while (!(await Bun.file(marker).exists()) && Date.now() < deadline)
          await Bun.sleep(25)
      })
      expect(yield* Effect.promise(() => Bun.file(marker).exists())).toBe(true)
      const registry = join(artifacts, "hosts", "built", "drive")
      const exists = (path: string) =>
        Effect.promise(() => readdir(path).then(() => true, () => false))
      expect(yield* exists(registry)).toBe(false)
      const launched = yield* Fiber.join(fiber)
      expect(yield* exists(registry)).toBe(true)
      const launchRecord = yield* Effect.promise(() =>
        Bun.file(join(artifacts, "hosts", "built", "rune", "launch.json")).json(),
      ) as { readonly pid: number }
      yield* launched.stop
      expect(yield* gone([launchRecord.pid])).toEqual([])
    })), 20_000)

  it.live("launches Rune with its own manifest, compatibility, failure and stop", () =>
    Effect.scoped(Effect.gen(function* () {
      const root = yield* temporary
      const artifacts = join(root, "artifacts")
      const instance = yield* launchInstance(root, artifacts)
      const binary = yield* fakeRuneBinary(root)
      const alice = yield* OpenCodeRune.launch(instance, {
        id: "alice",
        binary,
        viewport: { width: 1024, height: 640 },
        env: { FAKE_RUNE_MARK: "alice" },
        timeout: 10_000,
        compatibility: "required",
      })
      const bob = yield* OpenCodeRune.launch(instance, { id: "bob", binary, timeout: 10_000 })
      const a = yield* Effect.promise(() => readRuneLaunch(artifacts, "alice"))
      const b = yield* Effect.promise(() => readRuneLaunch(artifacts, "bob"))
      expect(a.launch.mark).toBe("alice")
      expect(a.launch.registry).toBe(join(artifacts, "hosts", "alice", "drive"))
      expect(a.launch.runeDirsRoot).toBe(join(artifacts, "hosts", "alice", "rune"))
      expect(a.launch.endpoint).toBe(a.manifest.endpoints.ui)
      expect(a.manifest.endpoints.ui).not.toBe(instance.endpoints.ui)
      expect(a.manifest.endpoints.ui).not.toBe(b.manifest.endpoints.ui)
      expect(a.manifest.endpoints.backend).toBe(instance.endpoints.backend)
      expect(a.manifest.viewport).toEqual({ cols: 1024, rows: 640 })
      expect(a.launch.argv).toEqual(["--server", "http://127.0.0.1:1", "--directory", instance.directory])
      expect(alice.compatibility).toMatchObject({
        _tag: "Negotiated",
        endpoint: a.manifest.endpoints.ui,
        role: "ui",
      })
      expect(bob.compatibility).toMatchObject({
        _tag: "Negotiated",
        endpoint: b.manifest.endpoints.ui,
        role: "ui",
      })
      expect(yield* Effect.promise(() => Bun.file(join(a.launch.runeDirsRoot, "launch.json")).exists())).toBe(true)
      expect(yield* Effect.promise(() => Bun.file(join(artifacts, "hosts", "alice", "logs", "rune.stdout.log")).exists())).toBe(true)
      expect(yield* Effect.promise(() => Bun.file(join(artifacts, "hosts", "alice", "logs", "rune.stderr.log")).exists())).toBe(true)

      yield* alice.stop
      expect(yield* gone([a.launch.pid])).toEqual([])
      const stopped = yield* Effect.raceFirst(
        alice.failure,
        Effect.sleep(100).pipe(Effect.as("still-running" as const)),
      )
      expect(stopped).toBe("still-running")
      yield* bob.stop
      expect(yield* gone([b.launch.pid])).toEqual([])
    })), 20_000)

  it.live("finishes native recording before killing Rune on scope teardown and stop", () =>
    Effect.gen(function* () {
      const root = yield* temporary
      const artifacts = join(root, "artifacts")
      const instance = yield* launchInstance(root, artifacts)
      const binary = yield* fakeRuneBinary(root)

      let scopeVideo = ""
      let scopePid = 0
      yield* Effect.scoped(
        Effect.gen(function* () {
          const launched = yield* OpenCodeRune.launch(instance, {
            id: "scope-recording",
            binary,
            recording: true,
            timeout: 10_000,
          })
          scopeVideo = launched._recording?.path ?? ""
          expect(scopeVideo).not.toBe("")
          const launch = yield* Effect.promise(() =>
            readRuneLaunch(artifacts, "scope-recording"),
          )
          scopePid = launch.launch.pid
        }),
      )
      expect(yield* gone([scopePid])).toEqual([])
      expect(yield* Effect.promise(() => Bun.file(scopeVideo).exists())).toBe(true)

      let stopVideo = ""
      let stopPid = 0
      yield* Effect.scoped(
        Effect.gen(function* () {
          const launched = yield* OpenCodeRune.launch(instance, {
            id: "stop-recording",
            binary,
            recording: true,
            timeout: 10_000,
          })
          stopVideo = launched._recording?.path ?? ""
          expect(stopVideo).not.toBe("")
          const launch = yield* Effect.promise(() =>
            readRuneLaunch(artifacts, "stop-recording"),
          )
          stopPid = launch.launch.pid
          yield* launched.stop
        }),
      )
      expect(yield* gone([stopPid])).toEqual([])
      expect(yield* Effect.promise(() => Bun.file(stopVideo).exists())).toBe(true)
    }),
    20_000,
  )

  it.live("fails when Rune cannot negotiate and compatibility is required", () =>
    Effect.scoped(Effect.gen(function* () {
      const root = yield* temporary
      const artifacts = join(root, "artifacts")
      const instance = yield* launchInstance(root, artifacts)
      const binary = yield* fakeRuneBinary(root)
      const exit = yield* OpenCodeRune.launch(instance, {
        id: "unnegotiated",
        binary,
        env: { FAKE_RUNE_NO_NEGOTIATE: "1" },
        timeout: 10_000,
        compatibility: "required",
      }).pipe(Effect.exit)
      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) {
        expect(String(exit)).toContain("SimulationCompatibilityError")
        expect(String(exit)).not.toContain("declares the terminal surface")
      }
    })), 20_000)

  it.live("fails the failure effect when Rune exits unexpectedly", () =>
    Effect.scoped(Effect.gen(function* () {
      const root = yield* temporary
      const artifacts = join(root, "artifacts")
      const instance = yield* launchInstance(root, artifacts)
      const binary = yield* fakeRuneBinary(root)
      const trigger = join(root, "exit-trigger")
      const launched = yield* OpenCodeRune.launch(instance, {
        id: "crash",
        binary,
        env: { FAKE_RUNE_EXIT_TRIGGER: trigger },
        timeout: 10_000,
      })
      // Only exit once launch (and its readiness checks) has completed.
      yield* Effect.promise(() => Bun.write(trigger, ""))
      const exit = yield* Effect.exit(launched.failure)
      expect(Exit.isFailure(exit)).toBe(true)
      expect(String(exit)).toContain("Rune exited with status 0")
    })), 20_000)

  it("needs no provider label for OpenCode's own models, which Rune shows without one", () => {
    const model = { providerID: "opencode", provider: "OpenCode Zen", name: "Big Pickle" }
    expect(OpenCodeRune.modelShown([{ id: "composer/model-name", label: "Big Pickle" }], model)).toBe(true)
    expect(OpenCodeRune.modelShown([{ id: "composer/model-name", label: "big-pickle" }], model)).toBe(false)
    expect(OpenCodeRune.modelShown([], model)).toBe(false)
  })
})

const launchInstance = (root: string, artifacts: string) =>
  Effect.gen(function* () {
    const directory = join(root, "project")
    const state = join(artifacts, "home", ".local", "state")
    yield* Effect.promise(async () => {
      await mkdir(join(state, "opencode"), { recursive: true })
      await mkdir(directory, { recursive: true })
      await writeFile(
        join(state, "opencode", "service.json"),
        JSON.stringify({ url: "http://127.0.0.1:1", password: "test-password" }),
      )
    })
    return {
      artifacts,
      directory,
      logs: join(artifacts, "logs"),
      endpoints: { ui: "ws://127.0.0.1:1", backend: "ws://127.0.0.1:2" },
      environment: {
        XDG_STATE_HOME: state,
        DRIVE_REGISTRY_DIR: join(artifacts, "drive"),
        OPENCODE_DRIVE_SCRIPTED: "1",
      },
      media: Effect.succeed(join(artifacts, "media")),
    } as unknown as OpenCodeInstance.Instance
  })

const fakeRuneBinary = (root: string) =>
  Effect.promise(async () => {
    const binary = join(root, "opencode-desktop")
    await writeFile(
      binary,
      `#!/bin/sh\nexec "${process.execPath}" "${resolve("test", "fixtures", "fake-rune.ts")}" "$@"\n`,
    )
    await chmod(binary, 0o755)
    return binary
  })

const readRuneLaunch = async (artifacts: string, id: string) => {
  const registry = join(artifacts, "hosts", id, "drive")
  const [manifestName] = await readdir(registry)
  const manifestPath = join(registry, manifestName!)
  return {
    manifestPath,
    manifest: await Bun.file(manifestPath).json() as {
      readonly endpoints: { readonly ui: string; readonly backend: string }
      readonly viewport: { readonly cols: number; readonly rows: number }
    },
    launch: await Bun.file(join(artifacts, "hosts", id, "rune", "launch.json")).json() as {
      readonly pid: number
      readonly argv: ReadonlyArray<string>
      readonly registry: string
      readonly runeDirsRoot: string
      readonly endpoint: string
      readonly mark?: string
    },
  }
}
