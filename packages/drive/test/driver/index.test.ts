import { readFile, readdir, rm, stat } from "node:fs/promises"
import { join, resolve } from "node:path"
import { expect, it } from "@effect/vitest"
import { Cause, Effect, Exit } from "effect"
import { Llm, OpenCodeDriver, llm, tool, tui } from "../../src/index.js"

const fakeOpenCode = [
  process.execPath,
  resolve("test", "fixtures", "fake-opencode.ts"),
]

it.live("runs and settles a complete scoped driver", () =>
  Effect.gen(function* () {
    const result = yield* OpenCodeDriver.useReport(
      {
        keepArtifacts: true,
        project: {
          git: true,
          files: {
            "src/seeded.ts": "export const seeded = true\n",
            ".opencode/cli.json": '{ "theme": { "name": "tokyonight", "mode": "dark" } }',
          },
        },
        config: {
          autoupdate: false,
          nested: { declared: true, winner: "declared" },
          items: ["declared"],
        },
        tuiConfig: { theme: { name: "catppuccin" } },
        setup: ({ config, tuiConfig }) =>
          Effect.sync(() => {
            config.nested = {
              ...config.nested as Record<string, boolean | string>,
              winner: "setup",
            }
            expect(tuiConfig.theme).toEqual({ name: "catppuccin", mode: "dark" })
            tuiConfig.theme = { name: "opencode", mode: "light" }
          }),
        hosts: {
          tui: tui({
            viewport: { cols: 96, rows: 32 },
          }),
          secondary: tui({ open: "manual" }),
          llm: llm(),
        },
        opencode: { command: fakeOpenCode },
      },
      ({ act, artifacts, hosts, opencode }) =>
        Effect.gen(function* () {
          expect(yield* opencode.server.info()).toMatchObject({
            version: "test",
            urls: [],
          })
          yield* hosts.llm.queue(
            Llm.text("library response", { delay: 0, chunkSize: 100 }),
          )
          yield* hosts.tui.submit("hello from library")
          yield* hosts.tui.waitFor("hello from library")
          yield* act({ host: "env", op: "start", args: { host: "secondary" } })
          yield* hosts.secondary.submit("hello from secondary")
          yield* hosts.secondary.waitFor("hello from secondary")
          return artifacts
        }),
      { export: ["video"] },
    )
    const artifacts = result.value
    const recording = result.report.recordings[0]

    yield* Effect.addFinalizer(() =>
      Effect.tryPromise({
        try: async () => {
          await rm(artifacts, { recursive: true, force: true })
          if (recording !== undefined)
            await rm(recording, { force: true })
        },
        catch: () => undefined,
      }).pipe(Effect.ignore),
    )

    expect(recording).toBeDefined()
    expect(
      yield* Effect.promise(() =>
        readFile(`${artifacts}/seeded-at-launch.txt`, "utf8"),
      ),
    ).toBe("export const seeded = true\n")
    expect(
      yield* Effect.promise(() =>
        readFile(
          `${artifacts}/files/.opencode/opencode.jsonc`,
          "utf8",
        ).then(JSON.parse),
      ),
    ).toMatchObject({
      autoupdate: false,
      nested: { declared: true, winner: "setup" },
      items: ["declared"],
    })
    expect(
      yield* Effect.promise(() =>
        readFile(
          `${artifacts}/files/.opencode/cli.json`,
          "utf8",
        ).then(JSON.parse),
      ),
    ).toEqual({ theme: { name: "opencode", mode: "light" } })
    expect(
      yield* Effect.promise(() =>
        readFile(`${artifacts}/backend-events.jsonl`, "utf8"),
      ),
    ).toContain("library response")
    expect(
      recording === undefined
        ? false
        : yield* exists(recording),
    ).toBe(true)

    for (const file of ["service.pid", "child.pid"]) {
      const pid = Number(
        yield* Effect.promise(() =>
          readFile(`${artifacts}/${file}`, "utf8"),
        ),
      )
      expect(isRunning(pid)).toBe(false)
    }
  }),
)

it.live("rejects missing hosts at runtime", () =>
  Effect.gen(function* () {
    const failure = yield* OpenCodeDriver.use({} as never, () => Effect.void).pipe(
      Effect.flip,
    )

    expect(failure).toMatchObject({
      _tag: "OpenCodeDriverError",
      operation: "hosts",
      message: "hosts option is required",
    })
  }),
)

it.live("rejects a setup callback that does not return an Effect", () =>
  Effect.gen(function* () {
    const failure = yield* OpenCodeDriver.use(
      {
        hosts: {},
        setup() {},
        opencode: { command: fakeOpenCode },
      },
      () => Effect.void,
    ).pipe(Effect.flip)

    expect(failure).toMatchObject({
      _tag: "OpenCodeDriverError",
      operation: "project.prepare",
      message: "setup must return an Effect",
    })
  }),
)

it.live("rejects pointer overlays on endpoints without recorded input evidence", () => Effect.gen(function* () {
  const failure = yield* OpenCodeDriver.make({
    hosts: { tui: tui({ pointerOverlay: true }) },
    export: ["video"],
    opencode: { command: [...fakeOpenCode, "omit-pointer-capability"] },
  }).pipe(Effect.scoped, Effect.flip)
  expect(failure).toMatchObject({
    _tag: "HostError",
    reason: "start-failed",
    message: "pointerOverlay requires an OpenCode endpoint with ui.recording.pointer",
  })
}))

it.live("supports explicit terminal settlement with make", () =>
  Effect.gen(function* () {
    let artifacts = ""
    yield* Effect.scoped(
      Effect.gen(function* () {
        const driver = yield* OpenCodeDriver.make({
          hosts: {
            tui: tui(),
            llm: llm(),
          },
          opencode: { command: fakeOpenCode },
        })
        artifacts = driver.artifacts
        yield* driver.hosts.llm.queue(
          Llm.text("explicit settlement", { delay: 0, chunkSize: 100 }),
        )
        const settlement = yield* driver.settle()
        expect(settlement).toMatchObject({
          artifacts: driver.artifacts,
          retained: false,
          compatibility: [
            { _tag: "Negotiated", role: "backend", protocolVersion: 1 },
            { _tag: "Negotiated", role: "ui", protocolVersion: 1 },
          ],
          recordings: [],
        })
        const error = yield* driver.hosts.tui.state().pipe(Effect.flip)
        expect(error).toMatchObject({
          _tag: "HostError",
          host: "tui",
          reason: "not-open",
        })
      }),
    )
    expect(
      yield* Effect.promise(() => stat(artifacts).then(() => true, () => false)),
    ).toBe(false)
  }),
)

it.live("rolls back a failed initial tool connection", () =>
  Effect.gen(function* () {
    const failure = yield* OpenCodeDriver.make({
      hosts: {},
      opencode: { command: [...fakeOpenCode, "reject-tool-handshake"] },
    }).pipe(
      Effect.scoped,
      Effect.timeoutOrElse({
        duration: 10_000,
        orElse: () => Effect.dieMessage("failed tool connection did not roll back"),
      }),
      Effect.flip,
    )
    expect(failure).toMatchObject({
      _tag: "OpenCodeDriverError",
      operation: "tools.connect",
    })
  }),
)

it.live("injects declared tool handlers for library drivers", () =>
  Effect.gen(function* () {
    const artifacts = yield* OpenCodeDriver.use(
      {
        keepArtifacts: true,
        opencode: { command: fakeOpenCode },
        hosts: {
          shell: tool("shell", {
            handle: () => Effect.succeed({ output: "controlled\n", exit: 0 }),
          }),
          llm: llm(),
        },
      },
      ({ artifacts, hosts }) =>
        hosts.llm.queue(Llm.finish()).pipe(Effect.as(artifacts)),
    )
    yield* Effect.addFinalizer(() =>
      Effect.promise(() => rm(artifacts, { recursive: true, force: true })),
    )
    const config = yield* Effect.promise(() =>
      readFile(`${artifacts}/files/.opencode/opencode.jsonc`, "utf8").then(JSON.parse),
    )
    expect(config.plugins).toEqual([
      expect.objectContaining({
        package: expect.stringMatching(/\/src\/tool\/plugin$/),
        options: expect.objectContaining({ tools: ["shell"] }),
      }),
    ])
  }),
)

it.live("exposes runtime controls for tools declared by name", () =>
  Effect.gen(function* () {
    const artifacts = yield* OpenCodeDriver.use(
      {
        keepArtifacts: true,
        opencode: { command: fakeOpenCode },
        hosts: {
          shell: tool("shell"),
          llm: llm(),
        },
      },
      ({ artifacts, hosts }) =>
        Effect.gen(function* () {
          yield* hosts.llm.queue(Llm.finish())
          return artifacts
        }),
    )
    yield* Effect.addFinalizer(() =>
      Effect.promise(() => rm(artifacts, { recursive: true, force: true })),
    )
    const config = yield* Effect.promise(() =>
      readFile(`${artifacts}/files/.opencode/opencode.jsonc`, "utf8").then(JSON.parse),
    )
    expect(config.plugins).toEqual([
      expect.objectContaining({
        package: expect.stringMatching(/\/src\/tool\/plugin$/),
        options: expect.objectContaining({ tools: ["shell"] }),
      }),
    ])
  }),
)

it.live("controls arbitrary provider-backed tools through the runtime lifecycle", () =>
  Effect.gen(function* () {
    const artifacts = yield* OpenCodeDriver.use(
      {
        keepArtifacts: true,
        opencode: {
          command: [...fakeOpenCode, "dynamic-tool", "reconnect-tool"],
        },
        hosts: {
          lookup: tool({
            name: "lookup",
            description: "Look up a value",
            inputSchema: {
              type: "object",
              properties: { query: { type: "string" } },
              required: ["query"],
            },
            outputSchema: {
              type: "object",
              properties: { answer: { type: "number" } },
              required: ["answer"],
            },
            options: { codemode: false },
          }),
          llm: llm(),
        },
      },
      ({ artifacts, hosts }) =>
        Effect.gen(function* () {
          const call = yield* hosts.lookup.take("call_lookup")
          expect(call).toMatchObject({
            id: "call_lookup",
            input: { query: "meaning" },
          })
          yield* hosts.lookup.progress(call.id, {
            phase: "searching",
            output: "Searching",
          })
          yield* hosts.lookup.succeed(call.id, {
            structured: { answer: 42 },
            content: [{ type: "text", text: "42" }],
          })
          yield* hosts.llm.queue(Llm.finish())
          return artifacts
        }),
    )
    yield* Effect.addFinalizer(() =>
      Effect.promise(() => rm(artifacts, { recursive: true, force: true })),
    )
    const events = (yield* Effect.promise(() =>
      readFile(`${artifacts}/tool-events.jsonl`, "utf8"),
    )).trim().split("\n").map((line) => JSON.parse(line))
    expect(events).toEqual([
      expect.objectContaining({ method: "tool.attach" }),
      expect.objectContaining({ method: "tool.attach" }),
      {
        method: "tool.update",
        params: {
          id: "tool_1",
          sequence: 0,
          update: {
            phase: "searching",
            output: "Searching",
          },
        },
      },
      {
        method: "tool.finish",
        params: {
          id: "tool_1",
          output: {
            structured: { answer: 42 },
            content: [{ type: "text", text: "42" }],
          },
        },
      },
      {
        method: "tool.attach",
        params: { tools: [] },
      },
    ])
  }),
)

it.live("surfaces a permanent tool reconnect failure", () =>
  Effect.gen(function* () {
    let artifacts = ""
    const result = yield* Effect.exit(
      OpenCodeDriver.use(
        {
          keepArtifacts: true,
          opencode: {
            command: [
              ...fakeOpenCode,
              "dynamic-tool",
              "reconnect-tool",
              "reject-tool-reconnect",
            ],
          },
          hosts: {
            lookup: tool({
              name: "lookup",
              description: "Look up a value",
              inputSchema: { type: "object" },
              options: { codemode: false },
            }),
          },
        },
        ({ artifacts: current }) =>
          Effect.gen(function* () {
            artifacts = current
            return yield* Effect.never
          }),
      ).pipe(
        Effect.timeoutOrElse({
          duration: 10_000,
          orElse: () => Effect.dieMessage("permanent tool reconnect failure was not observed"),
        }),
      ),
    )
    yield* Effect.addFinalizer(() =>
      artifacts === ""
        ? Effect.void
        : Effect.promise(() => rm(artifacts, { recursive: true, force: true })),
    )
    if (Exit.isSuccess(result))
      return yield* Effect.dieMessage("driver unexpectedly succeeded")
    expect(
      result.cause.reasons
        .filter(Cause.isFailReason)
        .map((reason) => reason.error),
    ).toContainEqual(
      expect.objectContaining({
        _tag: "OpenCodeDriverError",
        operation: "tools.connect",
      }),
    )
  }),
)

it.live("returns structured evidence from the safe lifecycle boundary", () =>
  Effect.gen(function* () {
    const result = yield* OpenCodeDriver.useReport(
      {
        keepArtifacts: true,
        hosts: {
          tui: tui(),
          llm: llm(),
        },
        opencode: { command: fakeOpenCode },
      },
      ({ artifacts, hosts }) =>
        hosts.llm.queue(Llm.finish()).pipe(Effect.as(artifacts)),
    )

    expect(result.value).toBe(result.report.artifacts)
    expect(result.report).toMatchObject({
      artifacts: result.value,
      retained: true,
      recordings: [],
      compatibility: [
        { _tag: "Negotiated", role: "backend", protocolVersion: 1 },
        { _tag: "Negotiated", role: "ui", protocolVersion: 1 },
      ],
    })
    yield* Effect.promise(() => rm(result.value, { recursive: true, force: true }))
  }),
)

it.live("settles and exports recordings when the user program fails", () =>
  Effect.gen(function* () {
    let artifacts = ""
    let recording = ""
    const result = yield* Effect.exit(
      OpenCodeDriver.useReport(
        {
          keepArtifacts: true,
          hosts: {
            tui: tui(),
            llm: llm(),
          },
          opencode: { command: fakeOpenCode },
        },
        ({ artifacts: current }) => {
          artifacts = current
          return Effect.fail("user program failed")
        },
        { export: ["video"] },
      ),
    )

    yield* Effect.addFinalizer(() =>
      Effect.promise(async () => {
        if (artifacts !== "") {
          const media = await mediaDirectory(artifacts).catch(() => undefined)
          if (media !== undefined) recording = join(media, "recording-tui.mp4")
          await rm(artifacts, { recursive: true, force: true })
        }
        if (recording !== "") await rm(recording, { force: true })
      }),
    )

    expect(Exit.isFailure(result)).toBe(true)
    if (artifacts !== "") {
      const media = yield* Effect.promise(() => mediaDirectory(artifacts))
      recording = join(media, "recording-tui.mp4")
    }
    expect(yield* exists(recording)).toBe(true)
    for (const file of ["service.pid", "child.pid"]) {
      const pid = Number(
        yield* Effect.promise(() =>
          readFile(`${artifacts}/${file}`, "utf8"),
        ),
      )
      expect(isRunning(pid)).toBe(false)
    }
  }),
)

it.live("preserves user and settlement failures", () =>
  Effect.gen(function* () {
    let artifacts = ""
    const result = yield* Effect.exit(
      OpenCodeDriver.useReport(
        {
          keepArtifacts: true,
          hosts: {
            tui: tui(),
            llm: llm(),
          },
          opencode: { command: fakeOpenCode },
        },
        ({ artifacts: current, hosts }) =>
          Effect.gen(function* () {
            artifacts = current
            yield* hosts.llm.queue(Llm.finish())
            yield* Effect.promise(async () => {
              const directory = `${current}/drive`
              for (const file of await readdir(directory)) {
                if (!file.endsWith(".json")) continue
                const manifest: unknown = JSON.parse(
                  await readFile(`${directory}/${file}`, "utf8"),
                )
                if (
                  typeof manifest === "object" &&
                  manifest !== null &&
                  "recording" in manifest &&
                  typeof manifest.recording === "object" &&
                  manifest.recording !== null &&
                  "timeline" in manifest.recording &&
                  typeof manifest.recording.timeline === "string"
                )
                  await rm(manifest.recording.timeline, { force: true })
              }
            })
            return yield* Effect.fail("user program failed")
          }),
        { export: ["video"] },
      ),
    )

    yield* Effect.addFinalizer(() =>
      Effect.promise(() => rm(artifacts, { recursive: true, force: true })),
    )
    if (Exit.isSuccess(result))
      return yield* Effect.dieMessage("driver unexpectedly succeeded")
    const failures = result.cause.reasons
      .filter(Cause.isFailReason)
      .map((reason) => reason.error)
    expect(failures).toContain("user program failed")
    expect(failures).toContainEqual(
      expect.objectContaining({
        _tag: "OpenCodeDriverError",
        operation: "recording.export",
      }),
    )
  }),
)

it.live("interrupts use when the backend disconnects", () =>
  Effect.gen(function* () {
    let artifacts = ""
    const result = yield* Effect.exit(
      OpenCodeDriver.use(
        {
          keepArtifacts: true,
          hosts: {},
          opencode: { command: fakeOpenCode },
        },
        ({ artifacts: current }) =>
          Effect.gen(function* () {
            artifacts = current
            const pid = Number(
              yield* Effect.promise(() =>
                readFile(`${current}/service.pid`, "utf8"),
              ),
            )
            process.kill(pid, "SIGKILL")
            return yield* Effect.never
          }),
      ).pipe(
        Effect.timeoutOrElse({
          duration: 10_000,
          orElse: () => Effect.dieMessage("backend disconnect was not observed"),
        }),
      ),
    )

    yield* Effect.addFinalizer(() =>
      Effect.promise(() => rm(artifacts, { recursive: true, force: true })),
    )
    if (Exit.isSuccess(result))
      return yield* Effect.dieMessage("driver unexpectedly succeeded")
    expect(Cause.squash(result.cause)).toMatchObject({
      _tag: "LlmControllerError",
      operation: "backend",
    })
  }),
)

it.live("closes TUIs and exports recordings after LLM settlement fails", () =>
  Effect.gen(function* () {
    let artifacts = ""
    let recording = ""
    yield* Effect.scoped(
      Effect.gen(function* () {
        const driver = yield* OpenCodeDriver.make({
          keepArtifacts: true,
          hosts: {
            tui: tui(),
            llm: llm(),
          },
          export: ["video"],
          opencode: { command: fakeOpenCode },
        })
        artifacts = driver.artifacts
        const media = yield* Effect.promise(() => mediaDirectory(artifacts))
        recording = join(media, "recording-tui.mp4")
        yield* driver.hosts.llm.queue(
          Llm.finish(),
          Llm.text("too late", { delay: 0 }),
        )
        yield* driver.hosts.tui.submit("trigger invalid response")
        const failure = yield* driver.settle().pipe(Effect.flip)
        expect(failure).toMatchObject({
          _tag: "LlmControllerError",
          operation: "respond",
        })
        expect(yield* exists(recording)).toBe(true)
        expect(
          (yield* driver.hosts.tui.state().pipe(Effect.flip)).reason,
        ).toBe("not-open")
      }),
    )

    yield* Effect.addFinalizer(() =>
      Effect.promise(async () => {
        await rm(artifacts, { recursive: true, force: true })
        await rm(recording, { force: true })
      }),
    )
    for (const file of ["service.pid", "child.pid"]) {
      const pid = Number(
        yield* Effect.promise(() =>
          readFile(`${artifacts}/${file}`, "utf8"),
        ),
      )
      expect(isRunning(pid)).toBe(false)
    }
  }),
)

it.live("force kills unresponsive processes and preserves their logs", () =>
  Effect.gen(function* () {
    const started = Date.now()
    const artifacts = yield* OpenCodeDriver.use(
      {
        keepArtifacts: true,
        hosts: {
          tui: tui(),
          llm: llm(),
        },
        opencode: {
          command: [...fakeOpenCode, "ignore-sigterm", "write-stdio"],
        },
      },
      ({ artifacts, hosts }) =>
        hosts.llm.queue(
          Llm.text("shutdown response", { delay: 0, chunkSize: 100 }),
        ).pipe(Effect.as(artifacts)),
    )
    const elapsed = Date.now() - started

    yield* Effect.addFinalizer(() =>
      Effect.promise(() => rm(artifacts, { recursive: true, force: true })),
    )

    expect(
      yield* Effect.promise(() =>
        readFile(`${artifacts}/logs/service.stdout.log`, "utf8"),
      ),
    ).toContain("fake opencode service stdout")
    expect(
      yield* Effect.promise(() =>
        readFile(`${artifacts}/logs/tui-tui.stderr.log`, "utf8"),
      ),
    ).toContain("fake opencode client stderr")
    expect(elapsed).toBeGreaterThanOrEqual(900)
    expect(elapsed).toBeLessThan(10_000)
    for (const file of ["service.pid", "child.pid"]) {
      const pid = Number(
        yield* Effect.promise(() =>
          readFile(`${artifacts}/${file}`, "utf8"),
        ),
      )
      expect(isRunning(pid)).toBe(false)
    }
  }),
)

const exists = (path: string) =>
  Effect.promise(() => stat(path).then(() => true, () => false))

async function mediaDirectory(artifacts: string): Promise<string> {
  const directory = join(artifacts, "drive")
  for (const file of await readdir(directory)) {
    if (!file.endsWith(".json")) continue
    const manifest: unknown = JSON.parse(
      await readFile(join(directory, file), "utf8"),
    )
    if (
      typeof manifest === "object" &&
      manifest !== null &&
      "media" in manifest &&
      typeof manifest.media === "string"
    )
      return manifest.media
  }
  throw new Error("no host manifest with a media directory")
}

function isRunning(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
