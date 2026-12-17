import { NodeServices } from "@effect/platform-node"
import { expect, it } from "@effect/vitest"
import { Effect, Fiber, Option } from "effect"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as Process from "../../src/instance/process.js"

const temporary = Effect.acquireRelease(
  Effect.promise(() => mkdtemp(join(tmpdir(), "opencode-drive-process-"))),
  (root) => Effect.promise(() => rm(root, { recursive: true, force: true })),
)

const waitForFile = (path: string) =>
  Effect.promise(async () => {
    const deadline = Date.now() + 5_000
    while (!(await Bun.file(path).exists())) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${path}`)
      await Bun.sleep(20)
    }
  })

const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

it.live("does not let an interrupted waiter poison process completion", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const process = yield* Process.spawn([
        globalThis.process.execPath,
        "-e",
        "setTimeout(() => process.exit(0), 100)",
      ])

      const early = yield* process.exitCode.pipe(Effect.timeoutOption(5))
      expect(Option.isNone(early)).toBe(true)
      expect(yield* process.exitCode).toBe(0)
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
)

it.live("forwards SIGTERM and waits for a graceful exit on interruption", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const root = yield* temporary
      const ready = join(root, "ready")
      const cleaned = join(root, "cleaned")
      const script = join(root, "child.ts")
      yield* Effect.promise(() =>
        Bun.write(
          script,
          `import { writeFileSync } from "node:fs"
const cleaned = ${JSON.stringify(cleaned)}
process.on("SIGTERM", () => {
  setTimeout(() => {
    writeFileSync(cleaned, "cleaned")
    process.exit(0)
  }, 100)
})
writeFileSync(${JSON.stringify(ready)}, String(process.pid))
setInterval(() => {}, 1000)
`,
        ),
      )
      const fiber = yield* Process.run(
        [globalThis.process.execPath, script],
        { stdout: "ignore", stderr: "ignore" },
      ).pipe(Effect.forkChild)
      yield* waitForFile(ready)
      yield* Fiber.interrupt(fiber)
      expect(yield* Effect.promise(() => Bun.file(cleaned).exists())).toBe(true)
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
)

it.live("force-kills an unresponsive process after the termination grace period", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const root = yield* temporary
      const ready = join(root, "ready")
      const script = join(root, "child.ts")
      yield* Effect.promise(() =>
        Bun.write(
          script,
          `import { writeFileSync } from "node:fs"
process.on("SIGTERM", () => undefined)
writeFileSync(${JSON.stringify(ready)}, String(process.pid))
setInterval(() => {}, 1000)
`,
        ),
      )
      const fiber = yield* Process.run(
        [globalThis.process.execPath, script],
        { stdout: "ignore", stderr: "ignore", terminateGraceMs: 200 },
      ).pipe(Effect.forkChild)
      yield* waitForFile(ready)
      const pid = Number(yield* Effect.promise(() => Bun.file(ready).text()))
      const started = Date.now()
      yield* Fiber.interrupt(fiber)
      expect(Date.now() - started).toBeGreaterThanOrEqual(100)
      expect(isAlive(pid)).toBe(false)
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
)

it.live("collects finite command output and status", () =>
  Process.run([
    globalThis.process.execPath,
    "-e",
    'console.log("stdout"); console.error("stderr")',
  ]).pipe(
    Effect.provide(NodeServices.layer),
    Effect.tap((output) =>
      Effect.sync(() => {
        expect(output).toEqual({
          status: 0,
          stdout: "stdout\n",
          stderr: "stderr\n",
        })
      }),
    ),
  ),
)
