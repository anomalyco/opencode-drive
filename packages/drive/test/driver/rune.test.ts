import { describe, expect, it } from "@effect/vitest"
import { Effect, Exit, Fiber } from "effect"
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as OpenCodeRune from "../../src/driver/rune.js"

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
    })))

  it.effect("runs a binary and builds a checkout", () =>
    Effect.scoped(Effect.gen(function* () {
      const root = yield* temporary
      const binary = join(root, "opencode-desktop")
      yield* Effect.promise(() => writeFile(binary, ""))
      expect(OpenCodeRune.resolveTarget({ binary }, {})).toEqual({ _tag: "Binary", path: binary })
      expect(OpenCodeRune.resolveTarget({ dev: root }, {})).toEqual({ _tag: "Checkout", path: root })
      // A directory given as the binary is run as given, not built.
      expect(OpenCodeRune.resolveTarget({ binary: root, dev: root }, {})).toEqual({ _tag: "Binary", path: root })
      expect(OpenCodeRune.resolveTarget({}, { OPENCODE_DRIVE_RUNE: root })).toEqual({ _tag: "Checkout", path: root })
      expect(OpenCodeRune.resolveTarget({}, { OPENCODE_DRIVE_RUNE: binary })).toEqual({ _tag: "Binary", path: binary })
      expect(OpenCodeRune.resolveTarget({}, {})).toBeUndefined()
    })))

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
      expect(yield* Effect.promise(() => OpenCodeRune.configuredModel(join(root, "missing")))).toBeUndefined()
    })))

  it("needs no provider label for OpenCode's own models, which Rune shows without one", () => {
    const model = { providerID: "opencode", provider: "OpenCode Zen", name: "Big Pickle" }
    expect(OpenCodeRune.modelShown([{ id: "composer/model-name", label: "Big Pickle" }], model)).toBe(true)
    expect(OpenCodeRune.modelShown([{ id: "composer/model-name", label: "big-pickle" }], model)).toBe(false)
    expect(OpenCodeRune.modelShown([], model)).toBe(false)
  })
})
