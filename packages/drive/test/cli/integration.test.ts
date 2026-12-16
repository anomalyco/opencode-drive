import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { chmod, mkdir, mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"

const roots: string[] = []

setDefaultTimeout(30_000)

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe("opencode-drive", () => {
  test("blocks and stops the instance after a script completes", async () => {
    const root = await temporary()
    const name = "script-test"
    const child = spawn(["run", fixture("script.ts")], root)
    const started = Date.now()
    const [status, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    expect(status).toBe(0)
    expect(Date.now() - started).toBeLessThan(10_000)
    const artifacts = artifactPath(stderr)
    expect(await Bun.file(join(artifacts, "script-result.json")).json()).toMatchObject({
      frame: { cols: 80, rows: 24 },
      gitWriteError: expect.stringContaining("must not modify Git metadata"),
      matches: true,
    })
    expect(await Bun.file(join(artifacts, "files", ".opencode", "opencode.jsonc")).json()).toMatchObject({
      autoupdate: false,
      model: "simulation/gpt-sim-model",
      providers: { simulation: { models: { "gpt-sim-model": {} } } },
      test: { declared: true, setup: true },
    })
    expect(await Bun.file(join(artifacts, "files", ".opencode", "cli.json")).json()).toEqual({
      session: { new_location: "inherit" },
      keybinds: { "session.new": "ctrl+n" },
      theme: { name: "opencode", mode: "light" },
    })
    const backendEvents = (await Bun.file(join(artifacts, "backend-events.jsonl")).text())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
    expect(
      backendEvents
        .filter((event) => event.method === "llm.chunk")
        .flatMap((event) => event.params.items)
        .filter((item) => item.type === "textDelta")
        .map((item) => item.text)
        .join(""),
    ).toBe("script response")
    expect(backendEvents.filter((event) => event.method === "llm.chunk").length).toBeGreaterThan(1)
    expect(
      backendEvents
        .filter((event) => event.method === "llm.chunk")
        .flatMap((event) => event.params.items)
        .every((item) => item.type !== "textDelta" || item.text.length <= 8),
    ).toBe(true)
    expect(backendEvents.filter((event) => event.method === "llm.finish")).toEqual([
      { method: "llm.finish", params: { id: "ex_mock", reason: "stop" } },
    ])
    expect(await Bun.file(join(artifacts, "seeded-at-launch.txt")).text()).toBe("export const seeded = true\n")
    expect(await Bun.file(join(artifacts, "files", "setup-seeded.txt")).text()).toBe("included in baseline\n")
    expect(await Bun.$`git status --porcelain`.cwd(join(artifacts, "files")).text()).toBe("")
    expect((await Bun.$`git log -1 --format=%s`.cwd(join(artifacts, "files")).text()).trim()).toBe("Initial commit")
    expect(await realpath(await Bun.file(join(artifacts, "child-cwd.txt")).text())).toBe(
      await realpath(join(artifacts, "files")),
    )
    expect(await Bun.file(join(artifacts, "service-argv.json")).json()).toEqual([
      "serve",
      "--service",
      "--port",
      expect.stringMatching(/^\d+$/),
    ])
    const pid = Number(await Bun.file(join(artifacts, "child.pid")).text())
    expect(running(pid)).toBe(false)
    expect(await Bun.file(join(root, "registry", `${name}.json`)).exists()).toBe(false)
  })

  test("protects Git metadata in scripts", async () => {
    const root = await temporary()
    const script = join(root, "prepared-git-script.ts")
    await Bun.write(
      script,
      `import { join } from "node:path"
import { defineScript } from "opencode-drive"
import * as Effect from "effect/Effect"

let setupGitError: string | undefined

export default defineScript({
  launch: "manual",
  project: { git: true },
  setup: ({ fs }) =>
    Effect.gen(function* () {
      setupGitError = yield* Effect.matchEffect(
        fs.writeFile(".GIT/config", "setup must not replace Git metadata\\n"),
        {
          onFailure: (error) => Effect.succeed(String(error)),
          onSuccess: () => Effect.succeed(undefined),
        },
      )
    }),
  run: ({ artifacts, fs }) =>
    Effect.gen(function* () {
      const runGitError = yield* Effect.matchEffect(
        fs.writeFile(".GIT/config", "run must not replace Git metadata\\n"),
        {
          onFailure: (error) => Effect.succeed(String(error)),
          onSuccess: () => Effect.succeed(undefined),
        },
      )
      yield* Effect.tryPromise(() =>
        Bun.write(
          join(artifacts, "prepared-git-result.json"),
          JSON.stringify({ runGitError, setupGitError }, undefined, 2) + "\\n",
        ),
      )
    }),
})
`,
    )
    const started = spawn(["run", script], root)
    expect(await started.exited).toBe(0)
    const artifacts = artifactPath(await new Response(started.stderr).text())
    expect(await Bun.file(join(artifacts, "prepared-git-result.json")).json()).toEqual({
      runGitError: expect.stringContaining("must not modify Git metadata"),
      setupGitError: expect.stringContaining("must not modify Git metadata"),
    })
  }, 10_000)

  test("cleans artifacts after a successful scripted run", async () => {
    const root = await temporary()
    const name = "script-cleanup-test"
    const child = spawn(["run", fixture("script.ts")], root, { keepArtifacts: false })
    const [status, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()])
    expect(status).toBe(0)
    const artifacts = artifactPath(stderr)
    expect(await Bun.file(artifacts).exists()).toBe(false)
    expect(await Bun.file(join(root, "registry", `${name}.json`)).exists()).toBe(false)
  })

  test("continues the script run when it catches a UI wait timeout", async () => {
    const root = await temporary()
    const name = "caught-timeout-test"
    const child = spawn(["run", fixture("caught-timeout-script.ts")], root)
    const [status, stdout] = await Promise.all([child.exited, new Response(child.stdout).text()])
    expect(status).toBe(0)
    expect(stdout).toContain("caught wait timeout: UiWaitTimeoutError")
    expect(await Bun.file(join(root, "registry", `${name}.json`)).exists()).toBe(false)
  }, 10_000)

  test("stops the whole run when a script crashes", async () => {
    const root = await temporary()
    const name = "crashing-script-test"
    const child = spawn(["run", fixture("crashing-script.ts")], root)
    const [status, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()])
    expect(status).toBe(1)
    const artifacts = artifactPath(stderr)
    expect(stderr).toContain("script crashed")
    expect(await Bun.file(join(root, "registry", `${name}.json`)).exists()).toBe(false)
    const pid = Number(await Bun.file(join(artifacts, "child.pid")).text())
    expect(running(pid)).toBe(false)
    expect(await Bun.file(join(artifacts, "child.pid")).exists()).toBe(true)
  })

  test("prints a nested cause once when a script error has an empty message", async () => {
    const root = await temporary()
    const child = spawn(["run", fixture("empty-message-script.ts")], root)
    const [status, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()])

    expect(status).toBe(1)
    expect(stderr).toContain("schema mismatch")
    expect(stderr.match(/schema mismatch/g)).toHaveLength(1)
    expect(stderr).not.toContain("program exited with status")
  })

  test("checks a typed script without modifying its source directory", async () => {
    const root = await temporary()
    const directory = join(root, "scripts")
    await mkdir(directory, { recursive: true })
    await Bun.write(
      join(directory, "valid.ts"),
      'import { Effect } from "effect"\nimport { HttpClient } from "effect/http"\nimport { defineScript } from "opencode-drive"\nvoid HttpClient\nexport default defineScript({ project: { git: true, files: { "src/index.ts": "export {}\\n" } }, run: () => Effect.sleep(1) })\n',
    )
    const checked = spawn(["check", join(directory, "valid.ts")], root)
    expect(await checked.exited).toBe(0)
    expect(await Bun.file(join(directory, "node_modules", "opencode-drive")).exists()).toBe(false)
    expect(await Bun.file(join(directory, "node_modules", ".bin", "tsgo")).exists()).toBe(false)
    expect(await Bun.file(join(directory, "node_modules")).exists()).toBe(false)

    await Bun.write(join(directory, "invalid.ts"), 'import { Effect } from "effect"\nEffect.sleep("wrong")\n')
    const invalid = spawn(["check", join(directory, "invalid.ts")], root)
    const invalidError = new Response(invalid.stderr).text()
    expect(await invalid.exited).toBe(1)
    expect(await invalidError).toContain("is not assignable to parameter of type")

    await Bun.write(
      join(directory, "plain-object.ts"),
      'import { Effect } from "effect"\nexport default { run: () => Effect.void }\n',
    )
    const plainObject = spawn(["check", join(directory, "plain-object.ts")], root)
    expect(await plainObject.exited).toBe(1)
    expect(await new Response(plainObject.stderr).text()).toContain(
      'kind',
    )

    await Bun.write(
      join(directory, "promise.ts"),
      'import { defineScript } from "opencode-drive"\nexport default defineScript({ run: async ({ ui }) => { await ui.submit("Hello") } })\n',
    )
    const promise = spawn(["check", join(directory, "promise.ts")], root)
    const promiseError = new Response(promise.stderr).text()
    expect(await promise.exited).toBe(1)
    expect(await promiseError).toContain("OpenCode Drive scripts are Effect-only")
    expect(await promiseError).toContain("Effect.gen(function* ()")

    await Bun.write(
      join(directory, "gui.ts"),
      'import { defineScript, Effect } from "opencode-drive"\nexport default defineScript({ launch: "gui", gui: { app: "OpenCode.app" }, run: ({ gui }) => Effect.promise(() => gui.bringToFront()) })\n',
    )
    const gui = spawn(["check", join(directory, "gui.ts")], root)
    expect(await gui.exited).toBe(1)

    await Bun.write(
      join(directory, "gui-rune.ts"),
      'import { defineScript, Effect } from "opencode-drive"\nexport default defineScript({ launch: "gui-rune", rune: { binary: "opencode-desktop", viewport: { width: 1280, height: 800 }, scale: 2, theme: "light" }, run: ({ ui }) => ui.submit("Hello").pipe(Effect.andThen(ui.screenshot("rune")), Effect.asVoid) })\n',
    )
    const rune = spawn(["check", join(directory, "gui-rune.ts")], root)
    expect(await rune.exited).toBe(0)
  }, 60_000)

  test("runs a script imported from the Drive source checkout", async () => {
    const root = await temporary()
    const name = "source-script-test"
    const child = spawn(["run", fixture("source-script.ts")], root)
    const [status, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()])

    expect(status).toBe(0)
    expect(stderr).not.toContain("Failed to register capture font")
  }, 10_000)

  test("creates a type-checkable Effect script without overwriting it", async () => {
    const root = await temporary()
    const file = join(root, "scripts", "drive.ts")
    const created = spawn(["script", "init", file], root)
    const [status, stdout] = await Promise.all([
      created.exited,
      new Response(created.stdout).text(),
    ])
    expect(status).toBe(0)
    expect(stdout.trim()).toBe(file)
    const source = await Bun.file(file).text()
    expect(source).toContain('import { defineScript, Effect, Llm } from "opencode-drive"')
    expect(source).toContain('llm.queue(Llm.text("The value is 1."))')

    const checked = spawn(["check", file], root)
    expect(await checked.exited).toBe(0)

    const repeated = spawn(["script", "init", file], root)
    expect(await repeated.exited).toBe(1)
    expect(await new Response(repeated.stderr).text()).toContain("script already exists")
    expect(await Bun.file(file).text()).toBe(source)
  }, 60_000)

  test("launches all TUIs explicitly for a manual UI script", async () => {
    const root = await temporary()
    const name = "manual-clients-test"
    const child = spawn(["run", fixture("manual-clients-script.ts")], root)
    const stderr = new Response(child.stderr).text()
    expect(await child.exited).toBe(0)
    const error = await stderr
    const artifacts = artifactPath(error)
    expect(await Bun.file(join(artifacts, "manual-clients.json")).json()).toEqual({
      apiVersion: "test",
      aliceFrame: { cols: 80, rows: 24 },
      aliceMatches: true,
      bobMatches: true,
      tuiBeforeServer: "launch the script server before launching TUIs",
      duplicateServer: "the script server has already been launched",
      aliceScreenshot: join(runOutputDirectory(root, artifacts, 0), "alice.png"),
      bobScreenshot: join(runOutputDirectory(root, artifacts, 0), "bob.png"),
    })
    expect((await Bun.file(join(artifacts, "launches.txt")).text()).trim().split("\n")).toHaveLength(2)
  }, 60_000)

  test("controls a statically declared tool from the running script", async () => {
    const root = await temporary()
    const child = spawn(["run", fixture("tool-control-script.ts")], root)
    const stderr = new Response(child.stderr).text()
    expect(await child.exited).toBe(0)
    const artifacts = artifactPath(await stderr)
    const events = (await Bun.file(join(artifacts, "tool-control-events.jsonl")).text())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
    expect(events).toEqual([
      { type: "progress", result: { output: "script progress\n" } },
      { type: "success", result: { output: "script success\n", exit: 0 } },
    ])
  }, 60_000)

  test("closes the automatic script's primary TUI", async () => {
    const root = await temporary()
    const child = spawn(["run", fixture("kill-primary-script.ts")], root)
    const stderr = new Response(child.stderr).text()
    expect(await child.exited).toBe(0)
  }, 60_000)

  test("kills and relaunches the scripted server and TUIs", async () => {
    const root = await temporary()
    const child = spawn(["run", fixture("kill-server-script.ts")], root)
    const stderr = new Response(child.stderr).text()
    expect(await child.exited).toBe(0)
    const error = await stderr
    const artifacts = artifactPath(error)
    const result = await Bun.file(join(artifacts, "kill-server-result.json")).json()
    expect(Number.isInteger(result.firstServer)).toBe(true)
    expect(Number.isInteger(result.secondServer)).toBe(true)
    expect(result.secondServer).not.toBe(result.firstServer)
    expect(dirname(result.aliceRecording)).toBe(runOutputDirectory(root, artifacts, 0))
    expect(basename(result.aliceRecording)).toMatch(/^recording-.*\.mp4$/)
    expect(await Bun.file(result.aliceRecording).exists()).toBe(true)
    const recordings = [...error.matchAll(/opencode-drive: recording (.+\.mp4)/g)].map((match) => match[1]!)
    expect(recordings).toHaveLength(2)
    expect(await Promise.all(recordings.map((path) => Bun.file(path).exists()))).toEqual([true, true])
    expect((await Bun.file(join(artifacts, "launches.txt")).text()).trim().split("\n")).toHaveLength(3)
  }, 60_000)

  test("retries a launch that fails after LLM attachment", async () => {
    const root = await temporary()
    const child = spawn(["run", fixture("failed-launch-retry-script.ts")], root, { fakeOpenCodeArgs: ["omit-service-registration"] })
    const stderr = new Response(child.stderr).text()
    expect(await child.exited).toBe(0)
    const artifacts = artifactPath(await stderr)
    const result = await Bun.file(join(artifacts, "failed-launch-retry.json")).json()
    expect(Number.isInteger(result.firstPid)).toBe(true)
    expect(Number.isInteger(result.secondPid)).toBe(true)
    expect(result.secondPid).not.toBe(result.firstPid)
  }, 60_000)

  test("rejects an invalid default-exported function before importing it", async () => {
    const root = await temporary()
    const marker = join(root, "imported.txt")
    const script = join(root, "callback-script.ts")
    await Bun.write(
      script,
      `import { writeFileSync } from "node:fs"
writeFileSync(${JSON.stringify(marker)}, "imported")
export default async function callbackScript() {}
`,
    )
    const child = spawn(["run", script], root)
    const [status, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    expect(status).toBe(1)
    expect(`${stdout}\n${stderr}`).toContain("not assignable")
    expect(await Bun.file(marker).exists()).toBe(false)

    const scriptMarker = join(root, "script-imported.txt")
    const invalidScript = join(root, "async-script.ts")
    await Bun.write(
      invalidScript,
      `import { writeFileSync } from "node:fs"
import { defineScript } from "opencode-drive"
writeFileSync(${JSON.stringify(scriptMarker)}, "imported")
export default defineScript({ run: async () => {} })
`,
    )
    const scriptChild = spawn(["run", invalidScript], root)
    const [scriptStatus, scriptStdout, scriptStderr] = await Promise.all([
      scriptChild.exited,
      new Response(scriptChild.stdout).text(),
      new Response(scriptChild.stderr).text(),
    ])
    expect(scriptStatus).toBe(1)
    expect(`${scriptStdout}\n${scriptStderr}`).toContain("not assignable")
    expect(await Bun.file(scriptMarker).exists()).toBe(false)
  })

  test("rejects an artifact root beneath ambient OpenCode configuration", async () => {
    const root = await temporary()
    await mkdir(join(root, ".opencode", "skills", "ambient"), { recursive: true })
    const script = join(root, "ambient-check.ts")
    await Bun.write(
      script,
      `import { defineScript } from "opencode-drive"
import * as Effect from "effect/Effect"
export default defineScript({ launch: "manual", run: () => Effect.void })
`,
    )
    const child = spawn(["check", script], root)
    const [status, stderr] = await Promise.all([
      child.exited,
      new Response(child.stderr).text(),
    ])
    expect(status).toBe(1)
    expect(stderr).toContain(`would inherit ambient OpenCode configuration from ${join(root, ".opencode")}`)
    expect(stderr).toContain("use a neutral TMPDIR")
  })

  test("rejects invalid rune options", async () => {
    const root = await temporary()
    for (const [field, expression] of [
      ["checkout", "{ checkout: 42 }"],
      ["id", "{ id: 42 }"],
      ["compatibility", '{ compatibility: "legacy" }'],
    ] as const) {
      const script = join(root, `invalid-rune-${field}.ts`)
      await Bun.write(
        script,
        `import { defineScript } from "opencode-drive"
import * as Effect from "effect/Effect"
const rune = ${expression}
export default defineScript({ launch: "manual", rune, run: () => Effect.void } as any)
`,
      )
      const child = spawn(["run", script], root)
      const [status, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ])
      expect(status, `${field}: ${stdout}\n${stderr}`).toBe(1)
      expect(`${stdout}\n${stderr}`, field).toContain(
        "script must default-export defineScript(...)",
      )
    }
  })

  test("does not apply primary TUI options to additional TUIs", async () => {
    const root = await temporary()
    const child = spawn(["run", fixture("tui-options-script.ts")], root)
    const stderr = new Response(child.stderr).text()
    expect(await child.exited).toBe(0)
    const artifacts = artifactPath(await stderr)
    expect(await Bun.file(join(artifacts, "tui-options.json")).json()).toEqual({
      primaryRecording: true,
      secondaryRecording: false,
    })
  })

  test.each(["setup", "run"] as const)("rejects a Promise-returning script %s callback", async (callback) => {
    const root = await temporary()
    const script = join(root, `promise-${callback}-script.js`)
    await Bun.write(
      script,
      callback === "setup"
        ? "// @ts-nocheck\n" + `import { Effect } from "effect"\nimport { defineScript } from "opencode-drive"\nexport default defineScript({ setup: async () => {}, run: () => Effect.void })\n`
        : "// @ts-nocheck\n" + `import { defineScript } from "opencode-drive"\nexport default defineScript({ run: async () => {} })\n`,
    )
    const child = spawn(["run", script], root)
    expect(await child.exited).toBe(1)
    expect(await new Response(child.stderr).text()).toContain(
      callback === "setup"
        ? "setup must return an Effect"
        : "script run must return an Effect",
    )
  })

  test("rejects a Promise-returning UI predicate", async () => {
    const root = await temporary()
    const script = join(root, "promise-predicate-script.js")
    await Bun.write(
      script,
      `// @ts-nocheck\nimport { defineScript } from "opencode-drive"\nexport default defineScript({ run: ({ ui }) => ui.waitFor(() => Promise.resolve(false)) })\n`,
    )
    const child = spawn(["run", script], root)
    expect(await child.exited).toBe(1)
    expect(await new Response(child.stderr).text()).toContain("ui.waitFor predicate must return a boolean or Effect")
  })

  test.each(["title-requests", "latest-title-requests"])(
    "routes %s outside the normal LLM response sequence",
    async (mode) => {
      const root = await temporary()
      const child = spawn(["run", fixture("title-script.ts")], root, { fakeOpenCodeArgs: [mode] })
      const stderr = new Response(child.stderr).text()
      expect(await child.exited).toBe(0)
      const artifacts = artifactPath(await stderr)
      const events = (await Bun.file(join(artifacts, "backend-events.jsonl")).text())
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
      const text = (id: string) =>
        events
          .filter((event) => event.method === "llm.chunk" && event.params.id === id)
          .flatMap((event) => event.params.items)
          .filter((item) => item.type === "textDelta")
          .map((item) => item.text)
          .join("")
      expect(text("ex_title")).toBe("Custom title")
      expect(text("ex_mock")).toBe("Normal response")
    },
  )

  test("serves typed LLM chunks and preserves an explicit finish", async () => {
    const root = await temporary()
    const child = spawn(["run", fixture("serve-script.ts")], root)
    const stderr = new Response(child.stderr).text()
    expect(await child.exited).toBe(0)
    const artifacts = artifactPath(await stderr)
    const events = (await Bun.file(join(artifacts, "backend-events.jsonl")).text())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
    expect(
      events
        .filter((event) => event.method === "llm.chunk")
        .flatMap((event) => event.params.items)
        .filter((item) => item.type === "textDelta")
        .map((item) => item.text)
        .join(""),
    ).toBe("served response")
    expect(
      events
        .filter((event) => event.method === "llm.chunk")
        .flatMap((event) => event.params.items)
        .filter((item) => item.type === "reasoningDelta")
        .map((item) => item.text)
        .join(""),
    ).toBe("thinking")
    expect(events.filter((event) => event.method === "llm.finish")).toEqual([
      { method: "llm.finish", params: { id: "ex_mock", reason: "length" } },
    ])
  })

  test("waits for a delayed request to accept a sent LLM response", async () => {
    const root = await temporary()
    const child = spawn(["run", fixture("script.ts")], root, { fakeOpenCodeArgs: ["10000", "250"] })
    expect(await child.exited).toBe(0)
  })

  test("stops a hanging script after the OpenCode child exits", async () => {
    const root = await temporary()
    const name = "exited-script-test"
    const child = spawn(["run", fixture("hanging-script.ts")], root, { fakeOpenCodeArgs: ["500"] })
    expect(await child.exited).toBe(0)
    expect(await Bun.file(join(root, "registry", `${name}.json`)).exists()).toBe(false)
  })

  test("uses a script's opencode.dev in legacy mode and ignores ambient OPENCODE_DRIVE_DEV", async () => {
    const root = await temporary()
    await disableDefaultOpencode(root)
    const scriptDev = await devCheckout(root, "script-dev")
    const ambient = await devCheckout(root, "ambient-dev")
    const script = join(root, "legacy-dev-program.ts")
    await Bun.write(
      script,
      `import { Effect } from "effect"
import { OpenCodeDriver } from "opencode-drive"
export default OpenCodeDriver.use({
  keepArtifacts: true,
  opencode: { dev: ${JSON.stringify(scriptDev.checkout)} },
}, () => Effect.void)
`,
    )
    const child = spawnIn(root, ["run", script], {
      OPENCODE_DRIVE_DEV: ambient.checkout,
    })
    const [status, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    expect(status, `${stdout}\n${stderr}`).toBe(0)
    expect(await Bun.file(scriptDev.marker).exists()).toBe(true)
    expect(await Bun.file(ambient.marker).exists()).toBe(false)
  }, 30_000)

  test("uses a script's opencode.dev in hosts mode", async () => {
    const root = await temporary()
    await disableDefaultOpencode(root)
    const hostsDev = await devCheckout(root, "hosts-dev")
    const script = join(root, "hosts-dev-program.ts")
    await Bun.write(
      script,
      `import { Effect } from "effect"
import { OpenCodeDriver } from "opencode-drive"
export default OpenCodeDriver.use({
  keepArtifacts: true,
  hosts: {},
  opencode: { dev: ${JSON.stringify(hostsDev.checkout)} },
}, () => Effect.void)
`,
    )
    const child = spawnIn(root, ["run", script])
    const [status, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    expect(status, `${stdout}\n${stderr}`).toBe(0)
    expect(await Bun.file(hostsDev.marker).exists()).toBe(true)
  }, 30_000)

  test("uses a defineScript opencode.dev checkout", async () => {
    const root = await temporary()
    await disableDefaultOpencode(root)
    const scriptDev = await devCheckout(root, "define-script-dev")
    const script = join(root, "dev-script.ts")
    await Bun.write(
      script,
      `import { defineScript } from "opencode-drive"
import * as Effect from "effect/Effect"
export default defineScript({
  launch: "manual",
  opencode: { dev: ${JSON.stringify(scriptDev.checkout)} },
  run: ({ server }) => server.launch().pipe(Effect.asVoid),
})
`,
    )
    const child = spawnIn(root, ["run", script])
    const [status, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    expect(status, `${stdout}\n${stderr}`).toBe(0)
    expect(await Bun.file(scriptDev.marker).exists()).toBe(true)
  }, 30_000)

  test("ignores OPENCODE_DRIVE_DEV when the script sets no target", async () => {
    const root = await temporary()
    await disableDefaultOpencode(root)
    const ambient = await devCheckout(root, "ambient-dev")
    const program = join(root, "hosts-ambient-program.ts")
    await Bun.write(
      program,
      `import { Effect } from "effect"
import { OpenCodeDriver } from "opencode-drive"
export default OpenCodeDriver.use({
  keepArtifacts: true,
  hosts: {},
}, () => Effect.void)
`,
    )
    const child = spawnIn(root, ["run", program], { OPENCODE_DRIVE_DEV: ambient.checkout })
    const [status, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    expect(status, `${stdout}\n${stderr}`).not.toBe(0)
    expect(await Bun.file(ambient.marker).exists()).toBe(false)
  }, 30_000)

  test("uses a gui-rune script's rune options and ignores ambient GUI/RUNE variables", async () => {
    const root = await temporary()
    const binary = join(root, "desktop-bin")
    await Bun.write(
      binary,
      `#!/bin/sh
exec ${JSON.stringify(process.execPath)} ${JSON.stringify(fixture("fake-rune.ts"))} "$@"
`,
    )
    await chmod(binary, 0o755)
    const result = join(root, "gui-rune-result.json")
    const script = join(root, "gui-rune-script.ts")
    await Bun.write(
      script,
      `import { defineScript } from "opencode-drive"
import * as Effect from "effect/Effect"
export default defineScript({
  launch: "gui-rune",
  project: { files: { ".opencode/opencode.jsonc": "{}" } },
  rune: { binary: ${JSON.stringify(binary)} },
  run: ({ ui }) =>
    Effect.gen(function* () {
      const state = yield* ui.state()
      yield* Effect.tryPromise(() =>
        Bun.write(${JSON.stringify(result)}, JSON.stringify({ editor: state.focused.editor })),
      ).pipe(Effect.asVoid)
    }),
})
`,
    )
    const child = spawnIn(root, ["run", script], {
      FAKE_OPENCODE_ARGS: "no-llm-request",
      OPENCODE_DRIVE_GUI: join(root, "ambient-gui"),
      OPENCODE_DRIVE_RUNE: join(root, "ambient-rune"),
    })
    const [status, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    expect(status, `${stdout}\n${stderr}`).toBe(0)
    expect(await Bun.file(result).json()).toEqual({ editor: true })

    const noTargetScript = join(root, "gui-rune-no-target.ts")
    await Bun.write(
      noTargetScript,
      `import { defineScript } from "opencode-drive"
import * as Effect from "effect/Effect"
export default defineScript({
  launch: "gui-rune",
  project: { files: { ".opencode/opencode.jsonc": "{}" } },
  run: () => Effect.void,
})
`,
    )
    const ambientChild = spawnIn(root, ["run", noTargetScript], {
      FAKE_OPENCODE_ARGS: "no-llm-request",
      OPENCODE_DRIVE_GUI: binary,
      OPENCODE_DRIVE_RUNE: binary,
    })
    const [ambientStatus, ambientStdout, ambientStderr] = await Promise.all([
      ambientChild.exited,
      new Response(ambientChild.stdout).text(),
      new Response(ambientChild.stderr).text(),
    ])
    expect(ambientStatus, `${ambientStdout}\n${ambientStderr}`).toBe(1)
    expect(`${ambientStdout}\n${ambientStderr}`).toContain(
      "gui-rune needs rune.binary, rune.checkout, or rune.dev",
    )
  }, 60_000)

})

async function devCheckout(root: string, name: string) {
  const checkout = join(root, name)
  const marker = join(root, `${name}.launched.json`)
  await Promise.all([
    mkdir(join(checkout, "packages", "cli", "src", "services"), { recursive: true }),
    mkdir(join(checkout, "packages", "tui", "node_modules", "@opentui", "solid", "scripts"), { recursive: true }),
    mkdir(join(checkout, "packages", "simulation"), { recursive: true }),
  ])
  await Promise.all([
    Bun.write(
      join(checkout, "packages", "cli", "src", "index.ts"),
      `await Bun.write(${JSON.stringify(marker)}, JSON.stringify({ argv: process.argv.slice(2) }))
process.argv.push("no-llm-request")
await import(${JSON.stringify(fixture("fake-opencode.ts"))})
`,
    ),
    Bun.write(join(checkout, "packages", "cli", "src", "services", "standalone.ts"), ""),
    Bun.write(join(checkout, "packages", "tui", "node_modules", "@opentui", "solid", "package.json"), "{}"),
    Bun.write(join(checkout, "packages", "tui", "node_modules", "@opentui", "solid", "scripts", "preload.js"), ""),
    Bun.write(join(checkout, "packages", "simulation", "package.json"), "{}"),
  ])
  return { checkout, marker }
}

async function disableDefaultOpencode(root: string) {
  const shim = join(root, "bin", "opencode2")
  await Bun.write(shim, "#!/bin/sh\necho unexpected default opencode2 >&2\nexit 1\n")
  await chmod(shim, 0o755)
}

function spawnIn(
  root: string,
  args: ReadonlyArray<string>,
  env: Readonly<Record<string, string>> = {},
) {
  return Bun.spawn([process.execPath, resolve("src/cli/index.ts"), ...args], {
    cwd: root,
    env: { ...baseEnv(root), ...env },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  })
}

function baseEnv(root: string) {
  return {
    ...process.env,
    DRIVE_REGISTRY_DIR: join(root, "registry"),
    OPENCODE_DRIVE_MEDIA_DIR: join(root, "output"),
    OPENCODE_DRIVE_KEEP_ARTIFACTS: "1",
    TMPDIR: root,
    PATH: `${join(root, "bin")}:${process.env.PATH ?? ""}`,
  }
}

function spawn(
  args: ReadonlyArray<string>,
  root: string,
  options: {
    readonly keepArtifacts?: boolean
    readonly fakeOpenCodeArgs?: ReadonlyArray<string>
    readonly env?: Readonly<Record<string, string>>
  } = {},
) {
  const env: Record<string, string> = {
    ...baseEnv(root),
    FAKE_OPENCODE_ARGS: (options.fakeOpenCodeArgs ?? []).join(" "),
    ...options.env,
  }
  if (options.keepArtifacts === false) delete env.OPENCODE_DRIVE_KEEP_ARTIFACTS
  return Bun.spawn([process.execPath, resolve("src/cli/index.ts"), ...args], {
    cwd: resolve("."),
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  })
}

function fixture(name: string) {
  return resolve("test", "fixtures", name)
}

function runOutputDirectory(root: string, artifacts: string, generation: number) {
  return join(root, "output", basename(artifacts), `generation-${generation}`)
}

async function temporary() {
  const root = await mkdtemp(join(tmpdir(), "opencode-drive-test-"))
  roots.push(root)
  await mkdir(join(root, "bin"), { recursive: true })
  const shim = join(root, "bin", "opencode2")
  await Bun.write(
    shim,
    `#!/bin/sh
exec ${JSON.stringify(process.execPath)} ${JSON.stringify(fixture("fake-opencode.ts"))} $FAKE_OPENCODE_ARGS "$@"
`,
  )
  await chmod(shim, 0o755)
  return root
}

function artifactPath(stderr: string) {
  const line = stderr.split("\n").find((value) => value.startsWith("opencode-drive: using artifacts "))
  if (!line) throw new Error("artifact path was not reported")
  return line.slice("opencode-drive: using artifacts ".length)
}

function running(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
