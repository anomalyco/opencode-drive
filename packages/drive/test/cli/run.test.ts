import { afterEach, describe, expect, test } from "vitest"
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { parseExportList } from "../../src/cli/export.js"
import { resolveTarget } from "../../src/driver/server.js"

const roots: string[] = []

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  )
})

describe("opencode-drive run", () => {
  test("type-checks and executes a default-exported Effect", async () => {
    const root = await temporary()
    const marker = join(root, "executed.txt")
    await Bun.write(join(root, "helper.ts"), 'export const value = "yes\\n"\n')
    const program = await writeProgram(
      root,
      "valid.ts",
      `import { Effect } from "effect"\nimport { HttpClient } from "effect/http"\nimport { OpenCodeDriver } from "opencode-drive"\nimport { value } from "./helper.ts"\nvoid OpenCodeDriver\nvoid HttpClient\nexport default Effect.promise(() => Bun.write(${JSON.stringify(marker)}, value))\n`,
    )

    const child = spawn(["run", program])
    const [status, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    expect(status, `${stdout}\n${stderr}`).toBe(0)
    expect(await Bun.file(marker).text()).toBe("yes\n")
    expect(await Bun.file(join(root, "node_modules")).exists()).toBe(false)
  }, 30_000)

  test("rejects a program with unprovided requirements before importing it", async () => {
    const root = await temporary()
    const marker = join(root, "imported.txt")
    const program = await writeProgram(
      root,
      "requirements.ts",
      `import type { Effect } from "effect"\nawait Bun.write(${JSON.stringify(marker)}, "imported\\n")\ndeclare const program: Effect.Effect<void, never, { readonly Missing: unique symbol }>\nexport default program\n`,
    )

    const child = spawn(["run", program])
    const [status, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    expect(status).toBe(1)
    expect(stderr).toContain("not assignable")
    expect(stdout).not.toContain("not assignable")
    expect(await Bun.file(marker).exists()).toBe(false)
    expect(await Bun.file(join(root, "node_modules")).exists()).toBe(false)
  }, 30_000)

  test("validates the imported value at runtime", async () => {
    const root = await temporary()
    const program = await writeProgram(
      root,
      "invalid.js",
      'const program = /** @type {import("effect/Effect").Effect<void, never, never>} */ ({})\nexport default program\n',
    )

    const child = spawn(["run", program])
    const [status, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    expect(status).toBe(1)
    expect(`${stdout}\n${stderr}`).toContain(
      "program must default-export a fully provided Effect",
    )
    expect(await Bun.file(join(root, "node_modules")).exists()).toBe(false)
  }, 30_000)

  test("runs a program imported from the Drive source checkout", async () => {
    const child = spawn(["run", resolve("test/fixtures/source-run.ts")])
    const [status, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])

    expect(status, `${stdout}\n${stderr}`).toBe(0)
  }, 30_000)

  test.each([
    [["run", "program.ts", "--command.ui.state"], "command flags"],
    [["run", "program.ts", "--", "argument"], "arguments after --"],
    [["run", "--dev", "x", "program.ts"], "Unrecognized flag: --dev"],
    [["run", "--gui", "x", "program.ts"], "Unrecognized flag: --gui"],
    [["run", "program.ts", "--export", "slides"], "invalid --export value"],
    [["run", "program.ts", "--export", "replay,slides"], "unknown export"],
    [["run", "program.ts", "--export", "none,replay"], "unknown export"],
  ] as const)("rejects unsupported invocation %#", async (args, message) => {
    const child = spawn(args)
    const [status, stderr] = await Promise.all([
      child.exited,
      new Response(child.stderr).text(),
    ])
    expect(status).toBe(1)
    expect(stderr).toContain(message)
  })

  test("stops OpenCode processes and removes temp dirs on SIGTERM", async () => {
    const root = await temporary()
    const tmp = join(root, "tmp")
    await mkdir(tmp, { recursive: true })
    const ready = join(root, "ready.txt")
    const program = await writeProgram(
      root,
      "signal.ts",
      `import { Effect } from "effect"
import { OpenCodeDriver, tui } from "opencode-drive"
export default OpenCodeDriver.use(
  {
    hosts: { alice: tui() },
    opencode: {
      command: [
        ${JSON.stringify(process.execPath)},
        ${JSON.stringify(resolve("test/fixtures/fake-opencode.ts"))},
        "no-llm-request",
      ],
    },
  },
  ({ artifacts }) =>
    Effect.gen(function* () {
      yield* Effect.promise(() => Bun.write(${JSON.stringify(ready)}, artifacts))
      return yield* Effect.never
    }),
)
`,
    )
    const child = Bun.spawn(
      [process.execPath, resolve("src/cli/index.ts"), "run", program],
      {
        cwd: resolve("."),
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        env: {
          ...process.env,
          TMPDIR: tmp,
          OPENCODE_DRIVE_MEDIA_DIR: join(root, "media"),
        },
      },
    )
    let artifacts = ""
    let pids: number[] = []
    try {
      await waitForFile(ready, child)
      artifacts = await Bun.file(ready).text()
      pids = await Promise.all(
        ["service.pid", "child.pid"].map(async (file) =>
          Number(await Bun.file(join(artifacts, file)).text()),
        ),
      )
      expect(pids.every((pid) => pid > 0)).toBe(true)
      child.kill("SIGTERM")
      const [status, stderr] = await Promise.all([
        child.exited,
        new Response(child.stderr).text(),
      ])
      expect(status, stderr).not.toBe(0)
      const deadline = Date.now() + 5_000
      while (pids.some((pid) => isRunning(pid)) && Date.now() < deadline)
        await Bun.sleep(25)
      expect(pids.map((pid) => isRunning(pid))).toEqual([false, false])
      expect(await Bun.file(artifacts).exists()).toBe(false)
      const entries = await readdir(tmp).catch(() => [] as string[])
      expect(
        entries.filter((entry) => entry.startsWith("opencode-drive-run-")),
      ).toEqual([])
      const runs = await readdir(join(tmp, "opencode-drive")).catch(
        () => [] as string[],
      )
      expect(runs.filter((entry) => entry.startsWith("run-"))).toEqual([])
    } finally {
      if (child.exitCode === null) {
        child.kill("SIGKILL")
        await child.exited
      }
      for (const pid of pids) {
        if (isRunning(pid)) process.kill(pid, "SIGKILL")
      }
      if (artifacts !== "") await rm(artifacts, { recursive: true, force: true })
    }
  }, 40_000)

  test("accepts --export none without exporting", async () => {
    const root = await temporary()
    const marker = join(root, "executed.txt")
    const program = await writeProgram(
      root,
      "none.ts",
      `import { Effect } from "effect"\nexport default Effect.promise(() => Bun.write(${JSON.stringify(marker)}, "yes"))\n`,
    )
    const child = spawn(["run", program, "--export", "none"])
    const [status, stderr] = await Promise.all([
      child.exited,
      new Response(child.stderr).text(),
    ])
    expect(status, stderr).toBe(0)
    expect(await Bun.file(marker).text()).toBe("yes")
  }, 30_000)
})

describe("run --export parsing", () => {
  test.each([
    ["none", []],
    ["replay", ["replay"]],
    ["video", ["video"]],
    ["replay,video", ["replay", "video"]],
    ["video,replay", ["video", "replay"]],
    [" replay , video ", ["replay", "video"]],
    ["replay,replay", ["replay"]],
  ] as const)("parses %j", (input, expected) => {
    expect(parseExportList(input)).toEqual(expected)
  })

  test.each(["", " ", "slides", "replay,slides", "none,replay", "replay,"])(
    "rejects %j with a clear error",
    (input) => {
      expect(() => parseExportList(input)).toThrow(/invalid --export value/)
    },
  )
})

describe("OpenCode target resolution", () => {
  test("uses only explicit script options", () => {
    expect(resolveTarget({ dev: "/script" })).toEqual({ dev: "/script" })
    expect(resolveTarget({ command: ["custom"] })).toEqual({ command: ["custom"] })
    expect(resolveTarget({})).toEqual({})
  })
})

function isRunning(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function waitForFile(file: string, child: Bun.Subprocess) {
  const deadline = Date.now() + 20_000
  while (Date.now() < deadline) {
    if (await Bun.file(file).exists()) return
    if (child.exitCode !== null)
      throw new Error(
        `opencode-drive exited before ready: ${await new Response(child.stderr).text()}`,
      )
    await Bun.sleep(50)
  }
  throw new Error(`timed out waiting for ${file}`)
}

function spawn(args: ReadonlyArray<string>) {
  return Bun.spawn([process.execPath, resolve("src/cli/index.ts"), ...args], {
    cwd: resolve("."),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  })
}

async function temporary() {
  const root = await mkdtemp(join(tmpdir(), "opencode-drive-run-test-"))
  roots.push(root)
  return root
}

async function writeProgram(root: string, name: string, contents: string) {
  const file = join(root, name)
  await Bun.write(file, contents)
  return file
}
