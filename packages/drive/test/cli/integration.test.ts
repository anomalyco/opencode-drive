import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { chmod, mkdir, mkdtemp, readdir, realpath, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { readReplaySync } from "../../src/replay/node.js"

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
    const artifacts = await artifactPath(root)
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

  test("prints one line per export for --export replay,video and writes a replay zip", async () => {
    const root = await temporary()
    const child = spawn(["run", fixture("script.ts"), "--export", "replay,video"], root)
    const [status, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    expect(status, stderr).toBe(0)
    const artifacts = await artifactPath(root)
    const media = runOutputDirectory(root, artifacts)
    const replayZip = join(media, `replay-${basename(artifacts)}.replay.zip`)
    const recording = join(media, "recording-tui.mp4")
    const lines = stdout.split("\n").filter((line) => line.length > 0)
    expect(lines).toEqual([
      `recording: ${recording}`,
      `replay: ${replayZip}`,
    ])
    expect(stderr).toBe("")
    expect(await Bun.file(replayZip).exists()).toBe(true)
    expect(await Bun.file(recording).exists()).toBe(true)
    expect(await Bun.file(join(media, "replay")).exists()).toBe(false)
    const archive = readReplaySync(replayZip)
    expect(archive.replay.format).toBe("replay-v1")
    expect(archive.replay.source.script).toBe(fixture("script.ts"))
    expect(archive.replay.outcome).toEqual({ status: "pass" })
    expect(archive.files).toContain("replay.json")
    expect(archive.files).toContain("videos/tui.mp4")
    expect(archive.files.some((entry) => entry.startsWith("shots/"))).toBe(false)
    expect(archive.files.some((entry) => entry.startsWith("frames/"))).toBe(true)
    expect(typeof archive.replay.boot.observe.tui?.videoAtMs).toBe("number")
  }, 60_000)

  test("--export replay implies video, prints only replay, and cleans the temp MP4", async () => {
    const root = await temporary()
    const child = spawn(["run", fixture("script.ts"), "--export", "replay"], root)
    const [status, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    expect(status, stderr).toBe(0)
    const artifacts = await artifactPath(root)
    const media = runOutputDirectory(root, artifacts)
    const replayZip = join(media, `replay-${basename(artifacts)}.replay.zip`)
    const lines = stdout.split("\n").filter((line) => line.length > 0)
    expect(lines).toEqual([`replay: ${replayZip}`])
    expect(await Bun.file(replayZip).exists()).toBe(true)
    expect(await Bun.file(join(media, "recording-tui.mp4")).exists()).toBe(false)
    expect(await Bun.file(join(media, "recording-tui.jsonl")).exists()).toBe(false)
    const archive = readReplaySync(replayZip)
    expect(archive.files).toContain("videos/tui.mp4")
    expect(archive.files.some((entry) => entry.startsWith("shots/"))).toBe(false)
    expect(archive.replay.videos).toEqual([
      expect.objectContaining({
        host: "tui",
        path: "videos/tui.mp4",
        mime: "video/mp4",
      }),
    ])
    expect(typeof archive.replay.boot.observe.tui?.videoAtMs).toBe("number")
    expect(
      typeof archive.replay.steps[0]?.observe.tui?.videoAtMs,
    ).toBe("number")
  }, 60_000)

  test("exports nothing by default", async () => {
    const root = await temporary()
    const child = spawn(["run", fixture("script.ts")], root)
    const [status, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    expect(status, stderr).toBe(0)
    expect(stdout).toBe("")
    expect(stderr).not.toContain("opencode-drive: replay folder")
    expect(stderr).not.toContain("opencode-drive: replay.json")
    expect(stderr).not.toContain("opencode-drive: recording ")
    expect(stderr).not.toContain("using artifacts")
    const artifacts = await artifactPath(root)
    const media = runOutputDirectory(root, artifacts)
    expect(await Bun.file(join(media, "replay")).exists()).toBe(false)
    const entries = await readdir(media).catch(() => [] as Array<string>)
    expect(entries.some((entry) => entry.endsWith(".replay.zip"))).toBe(false)
    expect(entries.some((entry) => entry.endsWith(".mp4"))).toBe(false)
  }, 60_000)

  test("prints recording lines even when settlement fails", async () => {
    const root = await temporary()
    const script = join(root, "settlement-failure.ts")
    await Bun.write(
      script,
      `import { Effect } from "effect"
import { OpenCodeDriver, tui } from "opencode-drive"
export default OpenCodeDriver.use({ hosts: { tui: tui() } }, ({ hosts }) =>
  hosts.tui.waitFor((state) => state.focused.editor).pipe(Effect.asVoid),
)
`,
    )
    const child = spawn(["run", script, "--export", "video"], root)
    const [status, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    expect(status, stderr).toBe(1)
    const lines = stdout.split("\n").filter((line) => line.length > 0)
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatch(/^recording: /)
    const recording = lines[0]!.slice("recording: ".length)
    expect(await Bun.file(recording).exists()).toBe(true)
    expect(recording).not.toContain("generation-")
    expect(stderr).toContain("unexpected LLM request")
  }, 60_000)

  test("prints replay lines when startup fails after replay recording began", async () => {
    const root = await temporary()
    const script = join(root, "startup-failure.ts")
    await Bun.write(
      script,
      `import { Effect } from "effect"
import { OpenCodeDriver, gui } from "opencode-drive"
export default OpenCodeDriver.use({ hosts: { desktop: gui() } }, () => Effect.void)
`,
    )
    const child = spawn(["run", script, "--export", "replay"], root, {
      fakeOpenCodeArgs: ["no-llm-request"],
    })
    const [status, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    expect(status, stderr).toBe(1)
    const lines = stdout.split("\n").filter((line) => line.length > 0)
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatch(/^replay: /)
    const replay = lines[0]!.slice("replay: ".length)
    expect(replay).not.toContain("generation-")
    expect(await Bun.file(replay).exists()).toBe(true)
    expect(stderr).toContain("gui() requires binary or checkout")
  }, 60_000)

  test("keeps runner stdout to export lines while routing logs to stderr", async () => {
    const root = await temporary()
    const script = join(root, "stdout-discipline.ts")
    await Bun.write(
      script,
      `import { Effect } from "effect"
import { OpenCodeDriver, tui } from "opencode-drive"
export default OpenCodeDriver.use({ hosts: { tui: tui() } }, ({ hosts }) =>
  Effect.gen(function* () {
    yield* Effect.log("effect log noise")
    console.log("console log noise")
    yield* hosts.tui.waitFor((state) => state.focused.editor)
  }),
)
`,
    )
    const child = spawn(["run", script, "--export", "video"], root, {
      fakeOpenCodeArgs: ["no-llm-request"],
    })
    const [status, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    expect(status, stderr).toBe(0)
    const lines = stdout.split("\n").filter((line) => line.length > 0)
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatch(/^recording: /)
    expect(stderr).toContain("effect log noise")
    expect(stderr).toContain("console log noise")
    expect(stdout).not.toContain("effect log noise")
    expect(stdout).not.toContain("console log noise")
  }, 60_000)

  test("keeps OpenCode child stdout and stderr out of Drive's stdout", async () => {
    const root = await temporary()
    const script = join(root, "child-stdio.ts")
    await Bun.write(
      script,
      `import { Effect } from "effect"
import { OpenCodeDriver, tui } from "opencode-drive"
export default OpenCodeDriver.use({ keepArtifacts: true, hosts: { tui: tui() } }, ({ hosts }) =>
  hosts.tui.waitFor((state) => state.focused.editor).pipe(Effect.asVoid),
)
`,
    )
    const child = spawn(["run", script], root, {
      fakeOpenCodeArgs: ["stdio-markers", "no-llm-request"],
    })
    const [status, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    expect(status, stderr).toBe(0)
    expect(stdout).toBe("")
    expect(stderr).toBe("")
    const artifacts = await artifactPath(root)
    expect(await Bun.file(join(artifacts, "logs", "service.stdout.log")).text()).toContain(
      "fake-service-stdout",
    )
    expect(await Bun.file(join(artifacts, "logs", "service.stderr.log")).text()).toContain(
      "fake-service-stderr",
    )
    expect(await Bun.file(join(artifacts, "logs", "tui-tui.stdout.log")).text()).toContain(
      "fake-client-stdout",
    )
    expect(await Bun.file(join(artifacts, "logs", "tui-tui.stderr.log")).text()).toContain(
      "fake-client-stderr",
    )
  }, 60_000)

  test("protects Git metadata in scripts", async () => {
    const root = await temporary()
    const script = join(root, "prepared-git-script.ts")
    await Bun.write(
      script,
      `import { join } from "node:path"
import { OpenCodeDriver } from "opencode-drive"
import * as Effect from "effect/Effect"

let setupGitError: string | undefined

export default OpenCodeDriver.use({
  keepArtifacts: true,
  hosts: {},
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
}, ({ artifacts, fs }) =>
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
)
`,
    )
    const started = spawn(["run", script], root, { fakeOpenCodeArgs: ["no-llm-request"] })
    expect(await started.exited).toBe(0)
    const artifacts = await artifactPath(root)
    expect(await Bun.file(join(artifacts, "prepared-git-result.json")).json()).toEqual({
      runGitError: expect.stringContaining("must not modify Git metadata"),
      setupGitError: expect.stringContaining("must not modify Git metadata"),
    })
  }, 10_000)

  test("cleans artifacts after a successful scripted run", async () => {
    const root = await temporary()
    const script = join(root, "cleanup.ts")
    await Bun.write(
      script,
      `import { Effect } from "effect"
import { OpenCodeDriver } from "opencode-drive"
export default OpenCodeDriver.use({ hosts: {} }, () => Effect.void)
`,
    )
    const child = spawn(["run", script], root, { fakeOpenCodeArgs: ["no-llm-request"] })
    const [status, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()])
    expect(status, stderr).toBe(0)
    expect(await readdir(join(root, "opencode-drive"))).toEqual([])
  })

  test("continues the script run when it catches a UI wait timeout", async () => {
    const root = await temporary()
    const name = "caught-timeout-test"
    const child = spawn(["run", fixture("caught-timeout-script.ts")], root)
    const [status, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    expect(status).toBe(0)
    expect(stdout).toBe("")
    expect(stderr).toContain("caught wait timeout: UiWaitTimeoutError")
    expect(await Bun.file(join(root, "registry", `${name}.json`)).exists()).toBe(false)
  }, 10_000)

  test("stops the whole run when a script crashes", async () => {
    const root = await temporary()
    const name = "crashing-script-test"
    const child = spawn(["run", fixture("crashing-script.ts")], root)
    const [status, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()])
    expect(status).toBe(1)
    const artifacts = await artifactPath(root)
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
      'import { Effect } from "effect"\nimport { HttpClient } from "effect/http"\nimport { OpenCodeDriver } from "opencode-drive"\nvoid HttpClient\nexport default OpenCodeDriver.use({ hosts: {}, project: { git: true, files: { "src/index.ts": "export {}\\n" } } }, () => Effect.sleep(1))\n',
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
      "error TS",
    )

    await Bun.write(
      join(directory, "promise.ts"),
      'import { OpenCodeDriver, tui } from "opencode-drive"\nexport default OpenCodeDriver.use({ hosts: { tui: tui() } }, async ({ hosts }) => { await hosts.tui.submit("Hello") })\n',
    )
    const promise = spawn(["check", join(directory, "promise.ts")], root)
    const promiseError = new Response(promise.stderr).text()
    expect(await promise.exited).toBe(1)
    expect(await promiseError).toContain("OpenCode Drive scripts are Effect-only")
    expect(await promiseError).toContain("Effect.gen(function* ()")

    await Bun.write(
      join(directory, "gui.ts"),
      'import { Effect } from "effect"\nimport { OpenCodeDriver, gui } from "opencode-drive"\nexport default OpenCodeDriver.use({ hosts: { desktop: gui({ binary: "opencode-desktop", viewport: { width: 1280, height: 800 } }) } }, ({ hosts }) => hosts.desktop.submit("Hello").pipe(Effect.andThen(hosts.desktop.screenshot("rune")), Effect.asVoid))\n',
    )
    const gui = spawn(["check", join(directory, "gui.ts")], root)
    expect(await gui.exited).toBe(0)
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
    expect(source).toContain('import { Llm, OpenCodeDriver, llm, tui } from "opencode-drive"')
    expect(source).toContain("hosts: {")
    expect(source).toContain('yield* hosts.llm.queue(Llm.text("The value is 1."))')
    expect(source).toContain('hosts.tui.submit("Read src/example.ts")')
    expect(source).toContain('hosts.tui.waitFor("The value is 1.")')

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
    const artifacts = await artifactPath(root)
    expect(await Bun.file(join(artifacts, "manual-clients.json")).json()).toEqual({
      apiVersion: "test",
      aliceFrame: { cols: 80, rows: 24 },
      aliceMatches: true,
      bobMatches: true,
      tuiBeforeServer: "launch the script server before launching TUIs",
      duplicateServer: 'host "server" is already running',
      aliceScreenshot: join(runOutputDirectory(root, artifacts), "alice.png"),
      bobScreenshot: join(runOutputDirectory(root, artifacts), "bob.png"),
    })
    expect((await Bun.file(join(artifacts, "launches.txt")).text()).trim().split("\n")).toHaveLength(2)
  }, 60_000)

  test("controls a statically declared tool from the running script", async () => {
    const root = await temporary()
    const child = spawn(["run", fixture("tool-control-script.ts")], root)
    const stderr = new Response(child.stderr).text()
    expect(await child.exited).toBe(0)
    const artifacts = await artifactPath(root)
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
    const child = spawn(["run", fixture("kill-server-script.ts"), "--export", "video"], root, { fakeOpenCodeArgs: ["dynamic-tool"] })
    const stdout = new Response(child.stdout).text()
    const stderr = new Response(child.stderr).text()
    expect(await child.exited).toBe(0)
    const output = await stdout
    const error = await stderr
    expect(error).toBe("")
    const artifacts = await artifactPath(root)
    const result = await Bun.file(join(artifacts, "kill-server-result.json")).json()
    expect(Number.isInteger(result.firstServer)).toBe(true)
    expect(Number.isInteger(result.secondServer)).toBe(true)
    expect(result.secondServer).not.toBe(result.firstServer)
    expect(result.lookupCalls).toEqual(["call_lookup", "call_lookup"])
    const toolEvents = (await Bun.file(join(artifacts, "tool-events.jsonl")).text())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { method: string; params: unknown })
    expect(toolEvents.filter((event) => event.method === "tool.attach")).toHaveLength(2)
    expect(toolEvents.filter((event) => event.method === "tool.finish")).toHaveLength(2)
    const media = runOutputDirectory(root, artifacts)
    const lines = output.split("\n").filter((line) => line.length > 0)
    expect(lines).toEqual([
      `recording: ${join(media, "recording-alice.mp4")}`,
      `recording: ${join(media, "recording-bob.mp4")}`,
      `recording: ${join(media, "recording-alice-2.mp4")}`,
    ])
    const recordings = lines.map((line) => line.slice("recording: ".length))
    expect(await Promise.all(recordings.map((path) => Bun.file(path).exists()))).toEqual([true, true, true])
    expect((await Bun.file(join(artifacts, "launches.txt")).text()).trim().split("\n")).toHaveLength(3)
  }, 60_000)

  test("retries a launch that fails after LLM attachment", async () => {
    const root = await temporary()
    const child = spawn(["run", fixture("failed-launch-retry-script.ts")], root, { fakeOpenCodeArgs: ["omit-service-registration-after-first"] })
    const stderr = new Response(child.stderr).text()
    expect(await child.exited).toBe(0)
    const artifacts = await artifactPath(root)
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
import { OpenCodeDriver } from "opencode-drive"
writeFileSync(${JSON.stringify(scriptMarker)}, "imported")
export default OpenCodeDriver.use({ hosts: {} }, async () => {})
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
      `import { OpenCodeDriver } from "opencode-drive"
import * as Effect from "effect/Effect"
export default OpenCodeDriver.use({ hosts: {} }, () => Effect.void)
`,
    )
    const child = spawn(["run", script], root)
    const [status, stderr] = await Promise.all([
      child.exited,
      new Response(child.stderr).text(),
    ])
    expect(status).toBe(1)
    expect(stderr).toContain(`would inherit ambient OpenCode configuration from ${join(root, ".opencode")}`)
    expect(stderr).toContain("use a neutral TMPDIR")
  })

  test("rejects removed replay and recording options when checking a script", async () => {
    const root = await temporary()
    for (const [name, source, message] of [
      [
        "replay",
        `import { Effect } from "effect"
import { OpenCodeDriver } from "opencode-drive"
export default OpenCodeDriver.use({ hosts: {}, replay: false }, () => Effect.void)
`,
        "replay",
      ],
      [
        "tui-recording",
        `import { Effect } from "effect"
import { OpenCodeDriver, tui } from "opencode-drive"
export default OpenCodeDriver.use({ hosts: { tui: tui({ recording: true }) } }, () => Effect.void)
`,
        "recording",
      ],
      [
        "gui-recording",
        `import { Effect } from "effect"
import { OpenCodeDriver, gui } from "opencode-drive"
export default OpenCodeDriver.use({ hosts: { desktop: gui({ recording: true }) } }, () => Effect.void)
`,
        "recording",
      ],
    ] as const) {
      const script = join(root, `removed-${name}.ts`)
      await Bun.write(script, source)
      const child = spawn(["check", script], root)
      const [status, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ])
      expect(status, `${name}: ${stdout}\n${stderr}`).toBe(1)
      expect(`${stdout}\n${stderr}`).toContain("error TS")
      expect(`${stdout}\n${stderr}`).toContain(message)
    }
  })

  test("rejects invalid gui host options", async () => {
    const root = await temporary()
    for (const [field, expression] of [
      ["binary", "{ binary: 42 }"],
      ["checkout", "{ checkout: 42 }"],
      ["viewport", "{ viewport: 42 }"],
    ] as const) {
      const script = join(root, `invalid-gui-${field}.ts`)
      await Bun.write(
        script,
        `import { Effect } from "effect"
import { OpenCodeDriver, gui } from "opencode-drive"
export default OpenCodeDriver.use({
  hosts: { desktop: gui(${expression}) },
}, () => Effect.void)
`,
      )
      const child = spawn(["check", script], root)
      const [status, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ])
      expect(status, `${field}: ${stdout}\n${stderr}`).toBe(1)
      expect(`${stdout}\n${stderr}`, field).toContain("error TS")
    }
  })

  test("ignores overlays without video and records every TUI with --export video", async () => {
    const root = await temporary()
    const none = spawn(["run", fixture("tui-options-script.ts")], root)
    const noneStdout = new Response(none.stdout).text()
    const noneStderr = new Response(none.stderr).text()
    expect(await none.exited).toBe(0)
    expect(await noneStdout).toBe("")
    expect(await noneStderr).toBe("")
    const noneArtifacts = await artifactPath(root)
    expect(await Bun.file(join(noneArtifacts, "tui-options.json")).json()).toEqual({
      marked: true,
    })

    const root2 = await temporary()
    const video = spawn(["run", fixture("tui-options-script.ts"), "--export", "video"], root2)
    const videoStdout = new Response(video.stdout).text()
    const videoStderr = new Response(video.stderr).text()
    expect(await video.exited).toBe(0)
    expect(await videoStderr).toBe("")
    const videoArtifacts = await artifactPath(root2)
    expect(await Bun.file(join(videoArtifacts, "tui-options.json")).json()).toEqual({
      marked: true,
    })
    const media = runOutputDirectory(root2, videoArtifacts)
    const lines = (await videoStdout).split("\n").filter((line) => line.length > 0)
    expect(lines.sort()).toEqual([
      `recording: ${join(media, "recording-secondary.mp4")}`,
      `recording: ${join(media, "recording-tui.mp4")}`,
    ].sort())
    const recordings = lines.map((line) => line.slice("recording: ".length))
    expect(await Promise.all(recordings.map((path) => Bun.file(path).exists()))).toEqual([true, true])
  })

  test("ignores pointerOverlay without video even on an endpoint without pointer evidence", async () => {
    const root = await temporary()
    const child = spawn(["run", fixture("pointer-options-script.ts")], root, { fakeOpenCodeArgs: ["omit-pointer-capability"] })
    const stderr = new Response(child.stderr).text()
    expect(await child.exited).toBe(0)
    const artifacts = await artifactPath(root)
    expect(await Bun.file(join(artifacts, "pointer-options.json")).json()).toEqual({
      rejected: null,
    })
  })

  test.each(["setup", "run"] as const)("rejects a Promise-returning script %s callback", async (callback) => {
    const root = await temporary()
    const script = join(root, `promise-${callback}-script.js`)
    await Bun.write(
      script,
      callback === "setup"
        ? "// @ts-nocheck\n" + `import { Effect } from "effect"\nimport { OpenCodeDriver } from "opencode-drive"\nexport default OpenCodeDriver.use({ hosts: {}, setup: async () => {} }, () => Effect.void)\n`
        : "// @ts-nocheck\n" + `import { OpenCodeDriver } from "opencode-drive"\nexport default OpenCodeDriver.use({ hosts: {} }, async () => {})\n`,
    )
    const child = spawn(["run", script], root)
    expect(await child.exited).toBe(1)
    expect(await new Response(child.stderr).text()).toContain(
      callback === "setup"
        ? "setup must return an Effect"
        : "not assignable",
    )
  })

  test("rejects a Promise-returning UI predicate", async () => {
    const root = await temporary()
    const script = join(root, "promise-predicate-script.js")
    await Bun.write(
      script,
      `// @ts-nocheck\nimport { OpenCodeDriver, tui } from "opencode-drive"\nexport default OpenCodeDriver.use({ hosts: { tui: tui() } }, ({ hosts }) => hosts.tui.waitFor(() => Promise.resolve(false)))\n`,
    )
    const child = spawn(["run", script], root)
    expect(await child.exited).toBe(1)
    expect(await new Response(child.stderr).text()).toContain("ui.waitFor predicate must return a boolean or Effect")
  })

  test.each(["title-requests", "latest-title-requests"])(
    "routes %s outside the normal LLM response sequence",
    async (mode) => {
      const root = await temporary()
      const child = spawn(["run", fixture("title-script.ts")], root, { fakeOpenCodeArgs: ["keep", "100", mode] })
      const stderr = new Response(child.stderr).text()
      expect(await child.exited).toBe(0)
      const artifacts = await artifactPath(root)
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
    const artifacts = await artifactPath(root)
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
    expect(await child.exited).toBe(1)
    expect(await Bun.file(join(root, "registry", `${name}.json`)).exists()).toBe(false)
  })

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

  test("uses a gui host's binary option and ignores ambient GUI/RUNE variables", async () => {
    const root = await temporary()
    const binary = join(root, "desktop-bin")
    await Bun.write(
      binary,
      `#!/bin/sh
exec ${JSON.stringify(process.execPath)} ${JSON.stringify(fixture("fake-rune.ts"))} "$@"
`,
    )
    await chmod(binary, 0o755)
    const result = join(root, "gui-result.json")
    const script = join(root, "gui-script.ts")
    await Bun.write(
      script,
      `import { OpenCodeDriver, gui } from "opencode-drive"
import * as Effect from "effect/Effect"
export default OpenCodeDriver.use({
  hosts: { desktop: gui({ binary: ${JSON.stringify(binary)} }) },
  project: { files: { ".opencode/opencode.jsonc": "{}" } },
}, ({ hosts }) =>
  Effect.gen(function* () {
    const state = yield* hosts.desktop.state()
    yield* Effect.tryPromise(() =>
      Bun.write(${JSON.stringify(result)}, JSON.stringify({ editor: state.focused.editor })),
    ).pipe(Effect.asVoid)
  }),
)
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

    const noTargetScript = join(root, "gui-no-target.ts")
    await Bun.write(
      noTargetScript,
      `import { Effect } from "effect"
import { OpenCodeDriver, gui } from "opencode-drive"
export default OpenCodeDriver.use({
  hosts: { desktop: gui() },
  project: { files: { ".opencode/opencode.jsonc": "{}" } },
}, () => Effect.void)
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
      "gui() requires binary or checkout",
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
    OPENCODE_DRIVE_MEDIA_DIR: join(root, "output"),
    TMPDIR: root,
    PATH: `${join(root, "bin")}:${process.env.PATH ?? ""}`,
  }
}

function spawn(
  args: ReadonlyArray<string>,
  root: string,
  options: {
    readonly fakeOpenCodeArgs?: ReadonlyArray<string>
    readonly env?: Readonly<Record<string, string>>
  } = {},
) {
  const env: Record<string, string> = {
    ...baseEnv(root),
    FAKE_OPENCODE_ARGS: (options.fakeOpenCodeArgs ?? []).join(" "),
    ...options.env,
  }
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

function runOutputDirectory(root: string, artifacts: string) {
  return join(root, "output", basename(artifacts))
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

async function artifactPath(root: string) {
  const base = join(root, "opencode-drive")
  const entries = await readdir(base).catch(() => [] as Array<string>)
  const runs = await Promise.all(
    entries
      .filter((entry) => entry.startsWith("run-"))
      .map(async (entry) => {
        const path = join(base, entry)
        const stats = await stat(path)
        return { path, mtime: stats.mtimeMs }
      }),
  )
  runs.sort((a, b) => b.mtime - a.mtime)
  if (runs[0] === undefined) throw new Error("no artifact directory was created")
  return runs[0].path
}

function running(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
