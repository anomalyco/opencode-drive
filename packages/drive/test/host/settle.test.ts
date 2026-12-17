import { readFile, readdir, rm, stat } from "node:fs/promises"
import { join, resolve } from "node:path"
import { describe, expect, it } from "@effect/vitest"
import { Cause, Effect, Exit, Ref } from "effect"
import { Llm, OpenCodeDriver, tui } from "../../src/index.js"
import { setExportReporter } from "../../src/log.js"
import type { Host, HostContext, HostError } from "../../src/index.js"
import type { HostRecordingHandle } from "../../src/host/types.js"

const fakeOpenCode = [
  process.execPath,
  resolve("test", "fixtures", "fake-opencode.ts"),
]
const quietFakeOpenCode = [...fakeOpenCode, "no-llm-request"]

const exists = (file: string) =>
  Effect.promise(() => stat(file).then(() => true, () => false))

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

const cleanup = (artifacts: string, ...paths: string[]) =>
  Effect.promise(async () => {
    if (artifacts !== "")
      await rm(artifacts, { recursive: true, force: true })
    for (const path of paths)
      if (path !== "") await rm(path, { force: true })
  }).pipe(Effect.ignore)

function isRunning(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

type OrderInstance = { readonly llm: HostContext["llm"] }
type OrderOps = Record<never, never>

function orderHost(
  observed: Ref.Ref<string>,
): Host<OrderInstance, OrderOps, Record<never, never>, Record<never, never>> {
  return {
    kind: "probe",
    open: "auto",
    lifecycle: false,
    start: (ctx) => Effect.succeed({ llm: ctx.llm }),
    act: () => Effect.die(new Error("order host has no ops")),
    stop: (instance) =>
      instance.llm.queue(Llm.finish()).pipe(
        Effect.exit,
        Effect.flatMap((result) =>
          Ref.set(observed, Exit.isSuccess(result) ? "accepted" : "rejected"),
        ),
      ),
    queries: () => ({}),
    helpers: () => ({}),
  }
}

type RecordingOps = Record<never, never>

function recordingHost(
  handle: HostRecordingHandle,
): Host<unknown, RecordingOps, Record<never, never>, Record<never, never>> {
  return {
    kind: "probe",
    open: "auto",
    lifecycle: false,
    start: (ctx) =>
      Effect.sync(() => {
        ctx.addRecording?.(handle)
        return undefined
      }),
    act: () => Effect.die(new Error("recording host has no ops")),
    stop: () => Effect.void,
    queries: () => ({}),
    helpers: () => ({}),
  }
}

type TimeoutOps = {
  readonly state: { readonly args?: never; readonly reply: void }
}

const timeoutHost: Host<
  unknown,
  TimeoutOps,
  Record<never, never>,
  Record<never, never>,
  "auto",
  OpenCodeDriver.UiTimeoutError
> = {
  kind: "probe",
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

type ExitOps = {
  readonly crash: { readonly args?: never; readonly reply: void }
}
type ExitInstance = {
  readonly report: (status: number) => Effect.Effect<void>
}

const exitHost: Host<
  ExitInstance,
  ExitOps,
  Record<never, never>,
  Record<never, never>,
  "auto",
  HostError
> = {
  kind: "probe",
  open: "auto",
  lifecycle: false,
  start: (ctx) =>
    Effect.succeed({
      report: (status) =>
        (ctx.reportUnexpectedExit ?? (() => Effect.void))({
          hostId: ctx.hostId,
          kindLabel: "OpenCode TUI",
          status,
        }),
    }),
  act: (instance) => instance.report(1),
  stop: () => Effect.void,
  queries: () => ({}),
  helpers: () => ({}),
}

describe("hosts settlement and recording lifecycle", () => {
  it.live("settles LLM work before stopping hosts", () =>
    Effect.gen(function* () {
      const observed = yield* Ref.make("unset")
      yield* OpenCodeDriver.use(
        {
          hosts: { probe: orderHost(observed) },
          opencode: { command: quietFakeOpenCode },
        },
        () => Effect.void,
      ).pipe(
        Effect.timeoutOrElse({
          duration: 10_000,
          orElse: () =>
            Effect.die(new Error("LLM settlement did not precede host stop")),
        }),
      )
      expect(yield* Ref.get(observed)).toBe("rejected")
    }),
  )

  it.live("attempts every recording export and preserves LLM settlement failures", () =>
    Effect.gen(function* () {
      const exported: string[] = []
      const reported: Array<{ kind: string; path: string }> = []
      setExportReporter((kind, path) => reported.push({ kind, path }))
      const result = yield* Effect.exit(
        OpenCodeDriver.useReport(
          {
            hosts: {
              failing: recordingHost({
                path: "/tmp/opencode-drive-failing.mp4",
                timeline: "/tmp/opencode-drive-failing.jsonl",
                finish: () => Effect.fail(new Error("recording failed")),
              }),
              ok: recordingHost({
                path: "/tmp/opencode-drive-ok.mp4",
                timeline: "/tmp/opencode-drive-ok.jsonl",
                finish: () =>
                  Effect.sync(() => {
                    exported.push("ok")
                    return "/tmp/opencode-drive-ok.mp4"
                  }),
              }),
            },
            opencode: { command: fakeOpenCode },
          },
          () => Effect.sleep(100),
        ),
      ).pipe(
        Effect.ensuring(Effect.sync(() => setExportReporter(undefined))),
      )

      expect(exported).toEqual(["ok"])
      expect(reported).toEqual([
        { kind: "recording", path: "/tmp/opencode-drive-ok.mp4" },
      ])
      if (Exit.isSuccess(result))
        return yield* Effect.die(new Error("settlement unexpectedly succeeded"))
      const failures = result.cause.reasons
        .filter(Cause.isFailReason)
        .map((reason) => reason.error)
      expect(failures).toContainEqual(
        expect.objectContaining({
          _tag: "OpenCodeDriverError",
          operation: "recording.finish",
          message: "recording failed",
        }),
      )
      expect(failures).toContainEqual(
        expect.objectContaining({
          _tag: "LlmSettlementError",
          unexpectedRequests: 1,
        }),
      )
    }),
  )

  it.live("settles cleanup and recordings before failing make's settle after a fatal timeout", () =>
    Effect.gen(function* () {
      let artifacts = ""
      let video = ""
      let timeline = ""
      yield* Effect.addFinalizer(() => cleanup(artifacts, video, timeline))

      const failure = yield* Effect.scoped(
        Effect.gen(function* () {
          const driver = yield* OpenCodeDriver.make({
            keepArtifacts: true,
            hosts: {
              alive: tui(),
              timeout: timeoutHost,
            },
            export: ["video"],
            opencode: { command: quietFakeOpenCode },
          })
          artifacts = driver.artifacts
          const media = yield* Effect.promise(() => mediaDirectory(artifacts))
          video = join(media, "recording-alive.mp4")
          timeline = join(media, "recording-alive.jsonl")
          const caught = yield* driver
            .act({ host: "timeout", op: "state" })
            .pipe(Effect.flip)
          expect(caught).toBeInstanceOf(OpenCodeDriver.UiTimeoutError)
          const settled = yield* driver.settle().pipe(Effect.flip)
          expect(yield* exists(video)).toBe(true)
          const stopped = yield* driver.hosts.alive
            .state()
            .pipe(Effect.flip)
          expect(stopped).toMatchObject({
            _tag: "HostError",
            host: "alive",
            reason: "not-open",
          })
          return settled
        }),
      )

      expect(failure).toBeInstanceOf(OpenCodeDriver.UiTimeoutError)
      const pid = Number(
        yield* Effect.promise(() =>
          readFile(`${artifacts}/child.pid`, "utf8"),
        ),
      )
      expect(isRunning(pid)).toBe(false)
    }),
  )

  it.live("reports a fatal timeout once after exporting host recordings", () =>
    Effect.gen(function* () {
      let artifacts = ""
      let video = ""
      let timeline = ""
      yield* Effect.addFinalizer(() => cleanup(artifacts, video, timeline))

      const result = yield* Effect.exit(
        OpenCodeDriver.useReport(
          {
            keepArtifacts: true,
            hosts: {
              alive: tui(),
              timeout: timeoutHost,
            },
            opencode: { command: quietFakeOpenCode },
          },
          (ctx) =>
            Effect.gen(function* () {
              artifacts = ctx.artifacts
              const media = yield* Effect.promise(() =>
                mediaDirectory(artifacts),
              )
              video = join(media, "recording-alive.mp4")
              timeline = join(media, "recording-alive.jsonl")
              yield* ctx
                .act({ host: "timeout", op: "state" })
                .pipe(Effect.ignore)
              return yield* Effect.never
            }),
          { export: ["video"] },
        ),
      ).pipe(
        Effect.timeoutOrElse({
          duration: 10_000,
          orElse: () =>
            Effect.die(new Error("fatal timeout guard was not reported")),
        }),
      )

      if (Exit.isSuccess(result))
        return yield* Effect.die(new Error("useReport unexpectedly succeeded"))
      const failures = result.cause.reasons
        .filter(Cause.isFailReason)
        .map((reason) => reason.error)
      expect(failures).toHaveLength(1)
      expect(failures[0]).toBeInstanceOf(OpenCodeDriver.UiTimeoutError)
      expect(yield* exists(video)).toBe(true)
      const pid = Number(
        yield* Effect.promise(() =>
          readFile(`${artifacts}/child.pid`, "utf8"),
        ),
      )
      expect(isRunning(pid)).toBe(false)
    }),
  )

  it.live("reports an unexpected host exit once and still exports recordings", () =>
    Effect.gen(function* () {
      let artifacts = ""
      let video = ""
      let timeline = ""
      yield* Effect.addFinalizer(() => cleanup(artifacts, video, timeline))

      const result = yield* Effect.exit(
        OpenCodeDriver.useReport(
          {
            keepArtifacts: true,
            hosts: {
              alive: tui(),
              exiting: exitHost,
            },
            opencode: { command: quietFakeOpenCode },
          },
          (ctx) =>
            Effect.gen(function* () {
              artifacts = ctx.artifacts
              const media = yield* Effect.promise(() =>
                mediaDirectory(artifacts),
              )
              video = join(media, "recording-alive.mp4")
              timeline = join(media, "recording-alive.jsonl")
              yield* ctx.act({ host: "exiting", op: "crash" })
              return yield* Effect.never
            }),
          { export: ["video"] },
        ),
      ).pipe(
        Effect.timeoutOrElse({
          duration: 10_000,
          orElse: () =>
            Effect.die(new Error("unexpected host exit was not reported")),
        }),
      )

      if (Exit.isSuccess(result))
        return yield* Effect.die(new Error("useReport unexpectedly succeeded"))
      const failures = result.cause.reasons
        .filter(Cause.isFailReason)
        .map((reason) => reason.error)
      expect(failures).toHaveLength(1)
      expect(failures[0]).toMatchObject({
        _tag: "OpenCodeDriverError",
        operation: "tui.exit",
        message: 'OpenCode TUI "exiting" exited with status 1',
      })
      expect(yield* exists(video)).toBe(true)
      const pid = Number(
        yield* Effect.promise(() =>
          readFile(`${artifacts}/child.pid`, "utf8"),
        ),
      )
      expect(isRunning(pid)).toBe(false)
    }),
  )

  it.live("starts, records, and stops a real tui host and exports its recording at settlement", () =>
    Effect.gen(function* () {
      let artifacts = ""
      let video = ""
      let timeline = ""
      yield* Effect.addFinalizer(() => cleanup(artifacts, video, timeline))

      const report = yield* OpenCodeDriver.useReport(
        {
          keepArtifacts: true,
          hosts: {
            rec: tui({ open: "manual" }),
          },
          opencode: { command: quietFakeOpenCode },
        },
        (ctx) =>
          Effect.gen(function* () {
            yield* ctx.act({
              host: "env",
              op: "start",
              args: { host: "rec" },
            })
            artifacts = ctx.artifacts
            const media = yield* Effect.promise(() =>
              mediaDirectory(artifacts),
            )
            video = join(media, "recording-rec.mp4")
            timeline = join(media, "recording-rec.jsonl")
            yield* ctx.hosts.rec.submit("hello recorded")
            yield* ctx.hosts.rec.waitFor("hello recorded")
            yield* ctx.act({
              host: "env",
              op: "stop",
              args: { host: "rec" },
            })
            expect(yield* exists(video)).toBe(false)
            const stopped = yield* ctx.hosts.rec.state().pipe(Effect.flip)
            expect(stopped).toMatchObject({
              _tag: "HostError",
              host: "rec",
              reason: "not-open",
            })
            return ctx.artifacts
          }),
        { export: ["video"] },
      )

      expect(report.report.recordings).toContain(video)
      expect(yield* exists(video)).toBe(true)
      const pid = Number(
        yield* Effect.promise(() =>
          readFile(`${artifacts}/child.pid`, "utf8"),
        ),
      )
      expect(isRunning(pid)).toBe(false)
    }),
  )
})
