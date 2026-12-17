import { readFile, rm } from "node:fs/promises"
import { resolve } from "node:path"
import { describe, expect, it } from "@effect/vitest"
import { Effect, Stream } from "effect"
import { Llm, OpenCodeDriver, llm, tui } from "../../src/index.js"
import type {
  Host,
  HostError,
  Observation,
  RecordedAction,
  StepRecorder,
} from "../../src/index.js"
import type { TuiInstance } from "../../src/host/tui.js"
import type { Terminal } from "../../src/client/protocol.js"

const fakeOpenCode = [
  process.execPath,
  resolve("test", "fixtures", "fake-opencode.ts"),
]
const quietFakeOpenCode = [...fakeOpenCode, "no-llm-request"]

function makeTestRecorder() {
  const actions: RecordedAction[] = []
  const registered: string[] = []
  const registrations: Array<{
    hostId: string
    host: { kind: string; surface?: "terminal" | "image"; meta?: unknown }
  }> = []
  const unregistered: string[] = []
  const settled: string[] = []
  const recorder: StepRecorder = {
    register: (hostId, host) =>
      Effect.sync(() => {
        registered.push(hostId)
        registrations.push({ hostId, host })
      }),
    unregister: (hostId) =>
      Effect.sync(() => {
        unregistered.push(hostId)
      }),
    step: (action, apply) => {
      actions.push(action)
      return apply
    },
    reserve: () => Effect.succeed({ index: actions.length }),
    complete: () => Effect.void,
    settled: (description) =>
      Effect.sync(() => {
        settled.push(description)
      }),
    event: () => Effect.void,
  }
  return { recorder, actions, registered, registrations, unregistered, settled }
}

const frameText = (frame: Terminal.CapturedFrame) =>
  frame.lines.map((line) => line.spans.map((span) => span.text).join("")).join("\n")

type ProbeOps = {
  readonly ping: { readonly args: { readonly value: string }; readonly reply: string }
}
type ProbeQueries = {
  readonly value: () => Effect.Effect<string>
  readonly recording: { readonly finish: () => Effect.Effect<string> }
}
type ProbeHelpers = {
  ping(value: string): Effect.Effect<string, HostError>
}
type ProbeInstance = { readonly recordingPath: string }

function probeHost(options: {
  readonly recording?: boolean
  readonly prepare?: (ctx: {
    readonly config: Record<string, unknown>
    readonly hostId: string
  }) => Effect.Effect<void>
} = {}): Host<ProbeInstance, ProbeOps, ProbeQueries, ProbeHelpers, "auto"> & {
  readonly surface: "terminal"
  readonly lifecycle: true
} {
  function act<K extends keyof ProbeOps & string>(
    _instance: ProbeInstance,
    op: K,
    args: ProbeOps[K]["args"],
  ): Effect.Effect<ProbeOps[K]["reply"]> {
    if (op === "ping")
      return Effect.succeed((args as ProbeOps["ping"]["args"]).value) as Effect.Effect<
        ProbeOps[K]["reply"]
      >
    return Effect.die(new Error(`unknown probe op ${op}`))
  }
  return {
    kind: "probe",
    surface: "terminal",
    open: "auto",
    lifecycle: true,
    ...(options.prepare === undefined ? {} : { prepare: options.prepare }),
    start: (ctx) =>
      Effect.sync(() => {
        if (options.recording === true)
          ctx.addRecording?.({
            path: "/tmp/opencode-drive-probe.mp4",
            timeline: "/tmp/opencode-drive-probe.jsonl",
            finish: () => Effect.succeed("/tmp/opencode-drive-probe.mp4"),
          })
        return { recordingPath: "/tmp/opencode-drive-probe.mp4" }
      }),
    act,
    stop: () => Effect.void,
    queries: () => ({
      value: () => Effect.succeed("ok"),
      recording: { finish: () => Effect.succeed("ok") },
    }),
    helpers: (bound) => ({
      ping: (value) => bound("ping", { value }),
    }),
  }
}

type EmptyOps = Record<never, never>
const idleHost: Host<unknown, EmptyOps, Record<never, never>, Record<never, never>> = {
  kind: "service",
  open: "auto",
  lifecycle: false,
  start: () => Effect.succeed(undefined),
  act: () => Effect.die(new Error("idle host has no ops")),
  stop: () => Effect.void,
  queries: () => ({}),
  helpers: () => ({}),
}

type TimeoutOps = { readonly state: { readonly args?: never; readonly reply: void } }
const timeoutHost: Host<
  unknown,
  TimeoutOps,
  Record<never, never>,
  Record<never, never>,
  "auto",
  OpenCodeDriver.UiTimeoutError
> = {
  kind: "service",
  open: "auto",
  lifecycle: false,
  start: () => Effect.succeed(undefined),
  act: () =>
    Effect.fail(
      new OpenCodeDriver.UiTimeoutError({
        operation: "state",
        milliseconds: 1,
        message: "ui.state timed out",
      }),
    ),
  stop: () => Effect.void,
  queries: () => ({}),
  helpers: () => ({}),
}

describe("hosts core runtime", () => {
  it.live("routes acts to the right TUI and manages host and server lifecycle", () =>
    Effect.gen(function* () {
      const rec = makeTestRecorder()
      const report = yield* OpenCodeDriver.useReport(
        {
          hosts: {
            alice: tui({ viewport: { cols: 80, rows: 24 } }),
            bob: tui({ open: "manual" }),
            recording: tui({ open: "manual" }),
            llm: llm(),
          },
          recorder: rec.recorder,
          opencode: { command: fakeOpenCode },
        },
        (ctx) =>
          Effect.gen(function* () {
            yield* ctx.hosts.llm.serve((_request, index) =>
              Stream.make(Llm.text(`ok ${index}`, { delay: 0, chunkSize: 100 })),
            )
            const closedRecording = ctx.hosts.recording.recording
            expect(typeof closedRecording.mark).toBe("function")
            expect("path" in closedRecording).toBe(false)
            expect("timeline" in closedRecording).toBe(false)
            expect("finish" in closedRecording).toBe(false)
            expect(
              (closedRecording as unknown as { readonly path?: unknown }).path,
            ).toBeUndefined()
            const unopenedRecording = yield* closedRecording
              .mark("unopened")
              .pipe(Effect.flip)
            expect(unopenedRecording).toMatchObject({
              _tag: "HostError",
              host: "recording",
              reason: "not-open",
            })
            // Queries resolve the current instance when run, not when built.
            const bobStateBeforeStart = ctx.hosts.bob.state()
            const bobMarkBeforeStart = ctx.hosts.bob.recording.mark("before start")
            expect(
              yield* bobStateBeforeStart.pipe(Effect.flip),
            ).toMatchObject({
              _tag: "HostError",
              host: "bob",
              reason: "not-open",
            })
            expect(
              yield* bobMarkBeforeStart.pipe(Effect.flip),
            ).toMatchObject({
              _tag: "HostError",
              host: "bob",
              reason: "not-open",
            })
            const bobQuery = yield* ctx.hosts.bob.state().pipe(Effect.flip)
            expect(bobQuery).toMatchObject({
              _tag: "HostError",
              host: "bob",
              reason: "not-open",
            })
            const bobAct = yield* ctx.hosts.bob
              .submit("no")
              .pipe(Effect.flip)
            expect(bobAct).toMatchObject({
              _tag: "HostError",
              host: "bob",
              reason: "not-open",
            })

            expect((yield* ctx.hosts.alice.state()).focused.editor).toBe(true)
            yield* ctx.hosts.alice.submit("hello alice")
            yield* ctx.hosts.alice.waitFor("hello alice")
            const aliceFrame = yield* ctx.hosts.alice.capture()
            expect(frameText(aliceFrame)).toContain("hello alice")
            expect(frameText(aliceFrame)).toContain("alice")
            expect("path" in ctx.hosts.alice.recording).toBe(false)
            expect("timeline" in ctx.hosts.alice.recording).toBe(false)
            expect("finish" in ctx.hosts.alice.recording).toBe(false)
            yield* ctx.hosts.alice.recording.mark("ignored without video")

            yield* ctx.act({ host: "env", op: "start", args: { host: "bob" } })
            const already = yield* ctx.act({
              host: "env",
              op: "start",
              args: { host: "bob" },
            }).pipe(Effect.flip)
            expect(already).toMatchObject({
              _tag: "HostError",
              host: "bob",
              reason: "already-open",
            })
            const bobFrame = yield* ctx.hosts.bob.capture()
            expect(frameText(bobFrame)).toContain("bob")
            expect(frameText(bobFrame)).not.toContain("hello alice")
            expect((yield* bobStateBeforeStart).focused.editor).toBe(true)
            yield* bobMarkBeforeStart
            const bobStateWhileOpen = ctx.hosts.bob.state()

            yield* ctx.hosts.bob.submit("hello bob")
            yield* ctx.hosts.bob.waitFor("hello bob")
            expect(frameText(yield* ctx.hosts.bob.capture())).toContain("hello bob")
            expect(frameText(yield* ctx.hosts.alice.capture())).not.toContain(
              "hello bob",
            )

            yield* ctx.act({ host: "bob", op: "click", args: { target: 1 } })
            const missingClick = yield* ctx.act({
              host: "bob",
              op: "click",
              args: { target: 99 },
            }).pipe(Effect.flip)
            expect(missingClick).toMatchObject({
              _tag: "UiWaitTimeoutError",
              operation: "click",
            })

            const rawAct = ctx.act as (action: unknown) => Effect.Effect<unknown, unknown>
            const autoStart = yield* rawAct({
              host: "env",
              op: "start",
              args: { host: "alice" },
            }).pipe(Effect.flip)
            expect(autoStart).toMatchObject({
              _tag: "HostError",
              host: "alice",
              reason: "not-lifecycle",
            })
            const cutWithoutNetwork = yield* ctx.act({ host: "env", op: "cut" }).pipe(
              Effect.flip,
            )
            expect(cutWithoutNetwork).toMatchObject({
              _tag: "OpenCodeDriverError",
              message: "network chaos requires the driver's network option",
            })

            yield* ctx.act({ host: "env", op: "stop", args: { host: "bob" } })
            expect(
              yield* bobStateWhileOpen.pipe(Effect.flip),
            ).toMatchObject({
              _tag: "HostError",
              host: "bob",
              reason: "not-open",
            })
            expect(
              yield* ctx.hosts.bob.submit("stopped").pipe(Effect.flip),
            ).toMatchObject({
              _tag: "HostError",
              host: "bob",
              reason: "not-open",
            })
            expect(
              yield* ctx.hosts.bob.capture().pipe(Effect.flip),
            ).toMatchObject({
              _tag: "HostError",
              host: "bob",
              reason: "not-open",
            })
            expect(
              yield* ctx.act({
                host: "env",
                op: "stop",
                args: { host: "bob" },
              }).pipe(Effect.flip),
            ).toMatchObject({
              _tag: "HostError",
              host: "bob",
              reason: "not-open",
            })

            yield* ctx.act({ host: "env", op: "start", args: { host: "bob" } })
            expect((yield* bobStateWhileOpen).focused.editor).toBe(true)
            yield* ctx.hosts.bob.submit("after restart")
            yield* ctx.hosts.bob.waitFor("after restart")
            expect(frameText(yield* ctx.hosts.bob.capture())).toContain("after restart")
            yield* ctx.act({ host: "env", op: "stop", args: { host: "bob" } })

            yield* ctx.act({ host: "env", op: "stop", args: { host: "server" } })
            expect(
              yield* ctx.act({
                host: "env",
                op: "stop",
                args: { host: "server" },
              }).pipe(Effect.flip),
            ).toMatchObject({
              _tag: "HostError",
              host: "server",
              reason: "not-open",
            })
            expect(frameText(yield* ctx.hosts.alice.capture())).toContain("hello alice")

            yield* ctx.act({ host: "env", op: "start", args: { host: "server" } })
            expect(
              yield* ctx.act({
                host: "env",
                op: "start",
                args: { host: "server" },
              }).pipe(Effect.flip),
            ).toMatchObject({
              _tag: "HostError",
              host: "server",
              reason: "already-open",
            })
            yield* ctx.act({ host: "env", op: "restart", args: { host: "server" } })

            yield* ctx.act({ host: "env", op: "stop", args: { host: "alice" } })
            expect(
              yield* ctx.hosts.alice.state().pipe(Effect.flip),
            ).toMatchObject({
              _tag: "HostError",
              host: "alice",
              reason: "not-open",
            })
          }),
      )

      expect(report.report.recordings).toEqual([])
      expect(rec.actions.filter((action) => action.op === "submit")).toEqual([
        { host: "bob", op: "submit", args: { text: "no" } },
        { host: "alice", op: "submit", args: { text: "hello alice" } },
        { host: "bob", op: "submit", args: { text: "hello bob" } },
        { host: "bob", op: "submit", args: { text: "stopped" } },
        { host: "bob", op: "submit", args: { text: "after restart" } },
      ])
      expect(
        rec.actions.some(
          (action) => action.op === "type" || action.op === "enter",
        ),
      ).toBe(false)
      expect(
        rec.actions
          .filter((action) => action.host === "env")
          .map((action) => ({
            op: action.op,
            host: (action.args as { readonly host?: string } | undefined)?.host,
          })),
      ).toEqual([
        { op: "start", host: "bob" },
        { op: "start", host: "bob" },
        { op: "start", host: "alice" },
        { op: "cut", host: undefined },
        { op: "stop", host: "bob" },
        { op: "stop", host: "bob" },
        { op: "start", host: "bob" },
        { op: "stop", host: "bob" },
        { op: "stop", host: "server" },
        { op: "stop", host: "server" },
        { op: "start", host: "server" },
        { op: "start", host: "server" },
        { op: "restart", host: "server" },
        { op: "stop", host: "alice" },
      ])
      expect(rec.registered).toContain("alice")
      expect(rec.registered.filter((host) => host === "bob")).toHaveLength(2)
      expect(rec.unregistered.filter((host) => host === "bob")).toHaveLength(2)
      expect(rec.settled.some((description) => description.startsWith("waitFor"))).toBe(
        true,
      )
      expect(
        rec.registrations.find((entry) => entry.hostId === "alice")?.host.meta,
      ).toMatchObject({
        viewport: { cols: 80, rows: 24 },
        keypressOverlay: false,
        pointerOverlay: false,
      })
      expect(
        rec.registrations.find((entry) => entry.hostId === "bob")?.host.meta,
      ).toEqual({
        keypressOverlay: false,
        pointerOverlay: false,
      })
    }),
  )

  it.live("shows keypress overlays in screenshots without video export", () =>
    Effect.gen(function* () {
      let artifacts = ""
      let screenshot = ""
      yield* Effect.addFinalizer(() =>
        Effect.promise(async () => {
          if (artifacts !== "") await rm(artifacts, { recursive: true, force: true })
          if (screenshot !== "") await rm(screenshot, { force: true })
        }),
      )
      yield* OpenCodeDriver.useReport(
        {
          keepArtifacts: true,
          hosts: {
            alice: tui({ keypressOverlay: true }),
          },
          opencode: { command: quietFakeOpenCode },
        },
        (ctx) =>
          Effect.gen(function* () {
            artifacts = ctx.artifacts
            yield* ctx.hosts.alice.press("escape")
            screenshot = yield* ctx.hosts.alice.screenshot("overlay")
            expect(screenshot.endsWith("overlay.png")).toBe(true)
            const bytes = yield* Effect.promise(() => readFile(screenshot))
            expect(bytes.length).toBeGreaterThan(0)
            const keypresses = yield* Effect.promise(() =>
              readFile(
                resolve(artifacts, "hosts", "alice", "input.keypresses.jsonl"),
                "utf8",
              ),
            )
            expect(keypresses).toContain('"label":"Esc"')
          }),
      )
    }),
  )

  it.live("runs prepare hooks before project config and keeps stopped host recordings", () =>
    Effect.gen(function* () {
      const setupSeen: unknown[] = []
      const report = yield* OpenCodeDriver.useReport(
        {
          keepArtifacts: true,
          network: true,
          hosts: {
            probe: probeHost({
              recording: true,
              prepare: ({ config, hostId }) =>
                Effect.sync(() => {
                  config.preparedBy = hostId
                }),
            }),
            idle: idleHost,
            llm: llm(),
          },
          setup: ({ config }) =>
            Effect.sync(() => {
              setupSeen.push(config.preparedBy)
            }),
          opencode: { command: fakeOpenCode },
        },
        (ctx) =>
          Effect.gen(function* () {
            yield* ctx.hosts.llm.queue(Llm.text("ok"))
            expect(setupSeen).toEqual(["probe"])
            expect(yield* ctx.hosts.probe.ping("pong")).toBe("pong")
            expect(yield* ctx.network.connections()).toBe(0)
            expect(yield* ctx.act({ host: "env", op: "cut" })).toBe(0)
            yield* ctx.act({
              host: "env",
              op: "network",
              args: { latencyMs: 5, jitterMs: 1 },
            })
            yield* ctx.act({ host: "env", op: "heal" })

            yield* ctx.act({ host: "env", op: "stop", args: { host: "probe" } })
            const stoppedQuery = yield* ctx.hosts.probe
              .value()
              .pipe(Effect.flip)
            expect(stoppedQuery).toMatchObject({
              _tag: "HostError",
              host: "probe",
              reason: "not-open",
            })
            const rawAct = ctx.act as (action: unknown) => Effect.Effect<unknown, unknown>
            const refused = yield* rawAct({
              host: "env",
              op: "stop",
              args: { host: "idle" },
            }).pipe(Effect.flip)
            expect(refused).toMatchObject({
              _tag: "HostError",
              host: "idle",
              reason: "not-lifecycle",
            })
            return ctx.artifacts
          }),
      )

      expect(report.report.recordings).toEqual(["/tmp/opencode-drive-probe.mp4"])
      expect(report.value).toBe(report.report.artifacts)
      const config = yield* Effect.promise(() =>
        readFile(
          `${report.report.artifacts}/files/.opencode/opencode.jsonc`,
          "utf8",
        ).then(JSON.parse),
      )
      expect(config.preparedBy).toBe("probe")
      yield* Effect.promise(() =>
        rm(report.report.artifacts, { recursive: true, force: true }),
      )
    }),
  )

  it.live("reports an unexpected host TUI exit as a run failure", () =>
    Effect.gen(function* () {
      const failure = yield* OpenCodeDriver.use(
        {
          hosts: { alice: tui(), llm: llm() },
          opencode: {
            command: [...fakeOpenCode, "no-llm-request", "crash", "exit-on-trigger"],
          },
        },
        (ctx) =>
          Effect.gen(function* () {
            // The program runs only after every auto host is ready; trigger the
            // exit now instead of racing a spawn lifetime against startup.
            yield* Effect.promise(() =>
              Bun.write(`${ctx.artifacts}/exit-trigger`, ""),
            )
            return yield* Effect.never
          }),
      ).pipe(
        Effect.timeoutOrElse({
          duration: 10_000,
          orElse: () => Effect.die(new Error("host TUI exit was not reported")),
        }),
        Effect.flip,
      )

      expect(failure).toMatchObject({
        _tag: "OpenCodeDriverError",
        operation: "tui.exit",
      })
      expect(failure.message).toContain(
        'OpenCode TUI "alice" exited with status 1',
      )
    }),
  )

  it.live("includes the TUI stderr tail in an unexpected host TUI exit error", () =>
    Effect.gen(function* () {
      const failure = yield* OpenCodeDriver.use(
        {
          hosts: { alice: tui() },
          opencode: {
            command: [
              ...quietFakeOpenCode,
              "write-stdio",
              "crash",
              "exit-on-trigger",
            ],
          },
        },
        (ctx) =>
          Effect.gen(function* () {
            yield* Effect.promise(() =>
              Bun.write(`${ctx.artifacts}/exit-trigger`, ""),
            )
            return yield* Effect.never
          }),
      ).pipe(
        Effect.timeoutOrElse({
          duration: 10_000,
          orElse: () => Effect.die(new Error("host TUI exit was not reported")),
        }),
        Effect.flip,
      )

      expect(failure).toMatchObject({
        _tag: "OpenCodeDriverError",
        operation: "tui.exit",
      })
      expect(failure.message).toContain(
        'OpenCode TUI "alice" exited with status 1',
      )
      expect(failure.message).toContain("fake opencode client stderr")
    }),
  )

  it.live("includes server stderr when the server exits before it is ready", () =>
    Effect.gen(function* () {
      const failure = yield* OpenCodeDriver.use(
        {
          hosts: {},
          opencode: {
            command: [
              process.execPath,
              "-e",
              "console.error('server start stderr'); process.exit(1)",
            ],
          },
        },
        () => Effect.void,
      ).pipe(
        Effect.timeoutOrElse({
          duration: 10_000,
          orElse: () => Effect.die(new Error("server startup failure was not reported")),
        }),
        Effect.flip,
      )

      expect(failure).toMatchObject({ _tag: "OpenCodeDriverError" })
      expect(failure.message).toContain("OpenCode exited with status 1")
      expect(failure.message).toContain("server start stderr")
    }),
  )

  it.live("fails make + settle with the fatal UiTimeoutError guard", () =>
    Effect.gen(function* () {
      const failure = yield* Effect.scoped(
        Effect.gen(function* () {
          const driver = yield* OpenCodeDriver.make({
            hosts: { timeout: timeoutHost, llm: llm() },
            opencode: { command: fakeOpenCode },
          })
          yield* driver.hosts.llm.queue(Llm.text("ok"))
          const caught = yield* driver
            .act({ host: "timeout", op: "state" })
            .pipe(Effect.flip)
          expect(caught).toBeInstanceOf(OpenCodeDriver.UiTimeoutError)
          return yield* driver.settle().pipe(Effect.flip)
        }),
      ).pipe(
        Effect.timeoutOrElse({
          duration: 10_000,
          orElse: () => Effect.die(new Error("fatal timeout guard did not fail settle")),
        }),
      )

      expect(failure).toBeInstanceOf(OpenCodeDriver.UiTimeoutError)
    }),
  )

  it.live("fails settlement when a normal LLM request is unanswered", () =>
    Effect.gen(function* () {
      const failure = yield* OpenCodeDriver.use(
        {
          hosts: { alice: tui() },
          opencode: { command: fakeOpenCode },
        },
        () => Effect.sleep(100),
      ).pipe(Effect.flip)

      expect(failure).toMatchObject({
        _tag: "LlmSettlementError",
        unexpectedRequests: 1,
      })
    }),
  )

  it.live("accepts elements and semantic nodes for focus and click", () =>
    Effect.gen(function* () {
      yield* OpenCodeDriver.use(
        {
          hosts: { alice: tui() },
          opencode: { command: quietFakeOpenCode },
        },
        (ctx) =>
          Effect.gen(function* () {
            const element = yield* ctx.hosts.alice.getElement(1)
            yield* ctx.act({ host: "alice", op: "focus", args: { target: element } })
            yield* ctx.hosts.alice.focus(element)
            yield* ctx.act({ host: "alice", op: "click", args: { target: element } })
            yield* ctx.hosts.alice.click(element, { x: 1, y: 1 })
            const node = yield* ctx.hosts.alice.getNode("prompt")
            yield* ctx.act({ host: "alice", op: "click", args: { target: node } })
            yield* ctx.hosts.alice.click(node, { x: 2, y: 2 })
            const missingFocus = yield* ctx.hosts.alice.focus(99).pipe(Effect.flip)
            expect(missingFocus).toMatchObject({
              _tag: "UiWaitTimeoutError",
              operation: "focus",
            })
          }),
      )
    }),
  )

  it.live("rejects invalid host ids before preparing the project", () =>
    Effect.gen(function* () {
      const failure = yield* OpenCodeDriver.use(
        {
          hosts: { "../escape": idleHost },
          opencode: { command: quietFakeOpenCode },
        },
        () => Effect.void,
      ).pipe(Effect.flip)
      expect(failure).toMatchObject({
        _tag: "OpenCodeDriverError",
        operation: "hosts",
      })
      expect(failure.message).toContain("invalid host id")
    }),
  )

  it.live("reserves the hosts directory as a project name", () =>
    Effect.gen(function* () {
      const failure = yield* OpenCodeDriver.use(
        {
          project: { name: "hosts" },
          hosts: { idle: idleHost },
          opencode: { command: quietFakeOpenCode },
        },
        () => Effect.void,
      ).pipe(Effect.flip)
      expect(failure).toMatchObject({
        _tag: "OpenCodeDriverError",
        operation: "project.prepare",
      })
      expect(failure.message).toContain('invalid project name "hosts"')
    }),
  )

  it.live("runs prepare hooks once on the merged config without losing deletions or fixtures", () =>
    Effect.gen(function* () {
      const report = yield* OpenCodeDriver.useReport(
        {
          keepArtifacts: true,
          project: {
            files: {
              "./.opencode/opencode.jsonc": JSON.stringify({
                model: "fixture/model",
                snapshots: true,
                fixtureOnly: "keep",
              }),
            },
          },
          hosts: {
            probe: probeHost({
              prepare: ({ config, hostId }) =>
                Effect.sync(() => {
                  delete config.snapshots
                  config.preparedBy = hostId
                }),
            }),
          },
          opencode: { command: quietFakeOpenCode },
        },
        () => Effect.void,
      )
      const config = yield* Effect.promise(() =>
        readFile(
          `${report.report.artifacts}/files/.opencode/opencode.jsonc`,
          "utf8",
        ).then(JSON.parse),
      )
      expect(config.model).toBe("fixture/model")
      expect(config.fixtureOnly).toBe("keep")
      expect(config.preparedBy).toBe("probe")
      expect("snapshots" in config).toBe(false)
      yield* Effect.promise(() =>
        rm(report.report.artifacts, { recursive: true, force: true }),
      )
    }),
  )

  it.live("caches host query objects and clears them across host stops", () =>
    Effect.gen(function* () {
      let queriesCalls = 0
      const sharedInstance = { open: true }
      const queryHost: Host<
        { readonly open: boolean },
        EmptyOps,
        { readonly value: () => Effect.Effect<string> },
        Record<never, never>,
        "manual"
      > & { readonly lifecycle: true } = {
        kind: "service",
        open: "manual",
        lifecycle: true,
        start: () => Effect.succeed(sharedInstance),
        act: () => Effect.die(new Error("query host has no ops")),
        stop: () => Effect.void,
        queries: () => {
          queriesCalls += 1
          return { value: () => Effect.succeed("ok") }
        },
        helpers: () => ({}),
      }
      yield* OpenCodeDriver.use(
        {
          hosts: { query: queryHost },
          opencode: { command: quietFakeOpenCode },
        },
        (ctx) =>
          Effect.gen(function* () {
            yield* ctx.act({ host: "env", op: "start", args: { host: "query" } })
            expect("value" in ctx.hosts.query).toBe(true)
            expect("value" in ctx.hosts.query).toBe(true)
            expect(queriesCalls).toBe(1)
            expect(yield* ctx.hosts.query.value()).toBe("ok")
            expect(queriesCalls).toBe(1)
            yield* ctx.act({ host: "env", op: "stop", args: { host: "query" } })
            yield* ctx.act({ host: "env", op: "start", args: { host: "query" } })
            expect(yield* ctx.hosts.query.value()).toBe("ok")
            expect(queriesCalls).toBe(2)
          }),
      )
    }),
  )

  it.effect("keeps tui observe failures typed instead of dying", () =>
    Effect.gen(function* () {
      const host = tui()
      const observe = host.observe
      if (observe === undefined)
        return yield* Effect.die(new Error("tui host has no observe"))
      const instance = {
        hostId: "alice",
        ui: {
          capture: () =>
            Effect.fail(
              new OpenCodeDriver.UiTimeoutError({
                operation: "capture",
                milliseconds: 1,
                message: "capture timed out",
              }),
            ),
        },
      } as unknown as TuiInstance
      const failure = yield* observe(instance).pipe(Effect.flip)
      expect(failure).toBeInstanceOf(OpenCodeDriver.UiTimeoutError)
    }),
  )

  it.live("applies the fatal UiTimeoutError guard to host observations", () =>
    Effect.gen(function* () {
      let observeEffect: Effect.Effect<Observation, unknown> | undefined
      const recorder: StepRecorder = {
        register: (_hostId, _host, observe) =>
          Effect.sync(() => {
            observeEffect = observe
          }),
        unregister: () => Effect.void,
        step: (_action, apply) => apply,
        reserve: () => Effect.succeed({ index: 0 }),
        complete: () => Effect.void,
        settled: () => Effect.void,
        event: () => Effect.void,
      }
      const observingHost: Host<
        unknown,
        EmptyOps,
        Record<never, never>,
        Record<never, never>
      > = {
        kind: "service",
        surface: "terminal",
        open: "auto",
        lifecycle: true,
        start: () => Effect.succeed(undefined),
        act: () => Effect.die(new Error("observing host has no ops")),
        observe: () =>
          Effect.fail(
            new OpenCodeDriver.UiTimeoutError({
              operation: "capture",
              milliseconds: 1,
              message: "capture timed out",
            }),
          ),
        stop: () => Effect.void,
        queries: () => ({}),
        helpers: () => ({}),
      }
      const failure = yield* Effect.scoped(
        Effect.gen(function* () {
          const driver = yield* OpenCodeDriver.make({
            hosts: { watch: observingHost },
            recorder,
            opencode: { command: quietFakeOpenCode },
          })
          if (observeEffect === undefined)
            return yield* Effect.die(
              new Error("recorder did not receive an observation"),
            )
          yield* Effect.exit(observeEffect)
          return yield* driver.settle().pipe(Effect.flip)
        }),
      ).pipe(
        Effect.timeoutOrElse({
          duration: 10_000,
          orElse: () =>
            Effect.die(new Error("observation timeout guard did not fail settle")),
        }),
      )
      expect(failure).toBeInstanceOf(OpenCodeDriver.UiTimeoutError)
    }),
  )
})
