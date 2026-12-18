import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import * as Cause from "effect/Cause"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import { describe, expect, it } from "@effect/vitest"
import type { Frontend, Terminal } from "../../src/client/protocol.js"
import type { GuiInstance } from "../../src/host/gui.js"
import type { TuiInstance } from "../../src/host/tui.js"
import {
  gui,
  HostError,
  OpenCodeDriver,
  tui,
  type Host,
} from "../../src/index.js"
import { runMediaDirectory } from "../../src/instance/media.js"
import { imageHash, screenHash } from "../../src/replay/hash.js"
import {
  ReplayRecorder,
  ReplayStore,
  ReplayStoreError,
  readReplay,
  type ReplayStoreService,
} from "../../src/replay/node.js"

const fakeOpenCode = [
  process.execPath,
  resolve("test", "fixtures", "fake-opencode.ts"),
  "no-llm-request",
]

const replayFile = (artifacts: string) =>
  join(
    runMediaDirectory(artifacts),
    `replay-${basename(artifacts)}.replay.zip`,
  )

const readRecordedReplay = (artifacts: string) =>
  Effect.gen(function* () {
    const file = replayFile(artifacts)
    const archive = yield* readReplay(file)
    return { file, replay: archive.replay, archive }
  })

const removeArtifacts = (artifacts: string) =>
  Effect.promise(() =>
    Promise.all([
      rm(artifacts, { recursive: true, force: true }),
      rm(dirname(replayFile(artifacts)), { recursive: true, force: true }),
    ]),
  )

const frame = (text: string): Terminal.CapturedFrame => ({
  cols: Math.max(1, [...text].length),
  rows: 1,
  cursor: [0, 0],
  lines: [
    {
      spans: [
        {
          text,
          fg: [216, 216, 216, 255],
          bg: [8, 8, 8, 255],
          attributes: 0,
          width: Math.max(1, [...text].length),
        },
      ],
    },
  ],
})

const makeTempDir = () =>
  Effect.acquireRelease(
    Effect.promise(() => mkdtemp(join(tmpdir(), "drive-recorder-"))),
    (dir) => Effect.promise(() => rm(dir, { recursive: true, force: true })),
  )

const makeUnitRecorder = () =>
  Effect.gen(function* () {
    const dir = yield* makeTempDir()
    const store = yield* ReplayStore.make(dir, {
      id: "unit-1",
      source: { tool: "drive", version: "3.0.0" },
      hosts: [],
    })
    const recorder = yield* ReplayRecorder.make(store)
    return { dir, store, recorder }
  })

const readReplayAt = (path: string) =>
  readReplay(path).pipe(Effect.map((archive) => archive.replay))

const terminalObserve = (current: () => Terminal.CapturedFrame) =>
  Effect.sync(() => ({
    kind: "terminal" as const,
    frame: current(),
  }))

type EmptyOps = Record<never, never>

describe("ReplayRecorder", () => {
  it.live("records a one-host run: submit is one step and waitFor settles it", () =>
    Effect.gen(function* () {
      const result = yield* OpenCodeDriver.useReport(
        {
          hosts: {
            alice: tui({ viewport: { cols: 80, rows: 24 } }),
          },
          opencode: { command: fakeOpenCode },
        },
        (ctx) =>
          Effect.gen(function* () {
            yield* ctx.hosts.alice.submit("hello")
            yield* ctx.hosts.alice.waitFor("hello")
            return ctx.artifacts
          }),
        { export: ["replay"] },
      )

      expect(result.report.replay).toBeDefined()
      expect(result.report.replay).toBe(replayFile(result.value))
      expect(result.report.recordings).toEqual([])
      const { replay, archive } = yield* readRecordedReplay(result.value)
      expect(replay.format).toBe("replay-v1")
      expect(replay.source.tool).toBe("drive")
      expect(replay.outcome).toEqual({ status: "pass" })
      expect(replay.hosts).toMatchObject([
        {
          id: "alice",
          kind: "opencode-tui",
          surface: "terminal",
          meta: { viewport: { cols: 80, rows: 24 } },
        },
      ])
      expect(replay.boot.observe.alice?.frame).toMatch(/^frames\/[0-9a-f]{64}\.json$/)
      expect(replay.boot.observe.alice?.screenHash).toMatch(/^sha256:/)
      // Replay implies video: the host is video-backed, so no redundant shots/ PNGs.
      expect(replay.boot.observe.alice?.screenshot).toBeUndefined()
      expect(typeof replay.boot.observe.alice?.videoAtMs).toBe("number")
      expect(replay.boot.observe.alice?.videoAtMs).toBeGreaterThanOrEqual(0)
      expect(archive.files).toContain("videos/alice.mp4")
      expect(archive.files.some((entry) => entry.startsWith("shots/"))).toBe(false)
      expect(archive.readVideo("videos/alice.mp4")?.byteLength).toBeGreaterThan(0)
      expect(replay.videos).toEqual([
        expect.objectContaining({
          host: "alice",
          path: "videos/alice.mp4",
          mime: "video/mp4",
        }),
      ])
      expect(replay.steps).toHaveLength(1)
      const step = replay.steps[0]!
      expect(step.action).toEqual({
        host: "alice",
        op: "submit",
        args: { text: "hello" },
      })
      expect(typeof step.tStartNs).toBe("string")
      expect(typeof step.tEndNs).toBe("string")
      expect(Number(step.tStartNs)).toBeGreaterThanOrEqual(0)
      expect(Number(step.tEndNs)).toBeGreaterThanOrEqual(Number(step.tStartNs))
      const observation = step.observe.alice!
      expect(observation.settled).toBe(true)
      expect(observation.frame).toMatch(/^frames\/[0-9a-f]{64}\.json$/)
      expect(observation.screenshot).toBeUndefined()
      expect(typeof observation.videoAtMs).toBe("number")
      expect(observation.videoAtMs).toBeGreaterThanOrEqual(0)
      expect(step.meta).toMatchObject({ waits: ["waitFor hello"] })
      yield* removeArtifacts(result.value)
    }),
  )

  it.live("observes a manual host from its env start step onward", () =>
    Effect.gen(function* () {
      const result = yield* OpenCodeDriver.useReport(
        {
          hosts: {
            alice: tui(),
            bob: tui({ open: "manual" }),
          },
          opencode: { command: fakeOpenCode },
        },
        (ctx) =>
          Effect.gen(function* () {
            yield* ctx.hosts.alice.submit("hello alice")
            yield* ctx.act({ host: "env", op: "start", args: { host: "bob" } })
            yield* ctx.hosts.bob.submit("hello bob")
            return ctx.artifacts
          }),
        { export: ["replay"] },
      )

      const { replay } = yield* readRecordedReplay(result.value)
      expect(replay.hosts.map((host) => host.id)).toEqual(["alice", "bob"])
      expect(Object.keys(replay.boot.observe)).toEqual(["alice"])
      expect(replay.steps.map((step) => step.action)).toEqual([
        { host: "alice", op: "submit", args: { text: "hello alice" } },
        { host: "env", op: "start", args: { host: "bob" } },
        { host: "bob", op: "submit", args: { text: "hello bob" } },
      ])
      expect(Object.keys(replay.steps[0]!.observe)).toEqual(["alice"])
      expect(Object.keys(replay.steps[1]!.observe).sort()).toEqual(["alice", "bob"])
      expect(Object.keys(replay.steps[2]!.observe).sort()).toEqual(["alice", "bob"])
      expect(replay.outcome).toEqual({ status: "pass" })
      yield* removeArtifacts(result.value)
    }),
  )

  it.live("records a failed program as fail with failedStep, but a caught wait timeout passes", () =>
    Effect.gen(function* () {
      let failedArtifacts: string | undefined
      const failure = yield* OpenCodeDriver.useReport(
        {
          hosts: { alice: tui() },
          opencode: { command: fakeOpenCode },
        },
        (ctx) =>
          Effect.gen(function* () {
            failedArtifacts = ctx.artifacts
            yield* ctx.hosts.alice.submit("hello")
            yield* ctx.act({
              host: "alice",
              op: "click",
              args: { target: 99 },
            })
          }),
          { export: ["replay"] },
      ).pipe(Effect.flip)

      expect(failure).toMatchObject({ _tag: "UiWaitTimeoutError" })
      expect(failedArtifacts).toBeDefined()
      const { replay: failed } = yield* readRecordedReplay(failedArtifacts!)
      expect(failed.outcome.status).toBe("fail")
      expect(failed.outcome.failedStep).toBe(1)
      expect(failed.steps).toHaveLength(2)
      expect(failed.steps[1]!.failures).toHaveLength(1)
      expect(failed.steps[1]!.failures![0]).toMatchObject({
        _tag: "UiWaitTimeoutError",
      })
      yield* removeArtifacts(failedArtifacts!)

      const caught = yield* OpenCodeDriver.useReport(
        {
          hosts: { alice: tui() },
          opencode: { command: fakeOpenCode },
        },
        (ctx) =>
          Effect.gen(function* () {
            yield* ctx.hosts.alice.submit("hello")
            yield* ctx
              .act({ host: "alice", op: "click", args: { target: 99 } })
              .pipe(Effect.catchTag("UiWaitTimeoutError", () => Effect.void))
            return ctx.artifacts
          }),
          { export: ["replay"] },
      )
      const { replay: passed } = yield* readRecordedReplay(caught.value)
      expect(passed.outcome).toEqual({ status: "pass" })
      expect(passed.steps).toHaveLength(2)
      expect(passed.steps[1]!.failures).toHaveLength(1)
      yield* removeArtifacts(caught.value)

      let afterCaughtArtifacts: string | undefined
      const afterCaught = yield* OpenCodeDriver.useReport(
        {
          hosts: { alice: tui() },
          opencode: { command: fakeOpenCode },
        },
        (ctx) =>
          Effect.gen(function* () {
            afterCaughtArtifacts = ctx.artifacts
            yield* ctx.hosts.alice.submit("hello")
            yield* ctx
              .act({ host: "alice", op: "click", args: { target: 99 } })
              .pipe(Effect.catchTag("UiWaitTimeoutError", () => Effect.void))
            return yield* Effect.fail(new Error("after caught step"))
          }),
          { export: ["replay"] },
      ).pipe(Effect.flip)
      expect(afterCaught).toBeInstanceOf(Error)
      expect((afterCaught as Error).message).toBe("after caught step")
      const { replay: unattributed } = yield* readRecordedReplay(afterCaughtArtifacts!)
      expect(unattributed.outcome.status).toBe("fail")
      expect(unattributed.outcome.failedStep).toBeUndefined()
      expect(unattributed.steps).toHaveLength(2)
      yield* removeArtifacts(afterCaughtArtifacts!)
    }),
  )

  it.live("no export writes no replay and leaves RunReport.replay unset", () =>
    Effect.gen(function* () {
      const result = yield* OpenCodeDriver.useReport(
        {
          hosts: { alice: tui() },
          opencode: { command: fakeOpenCode },
        },
        (ctx) =>
          Effect.gen(function* () {
            yield* ctx.hosts.alice.submit("hello")
            yield* ctx.hosts.alice.waitFor("hello")
            return ctx.artifacts
          }),
      )
      expect(result.report.replay).toBeUndefined()
      const files = yield* Effect.promise(() =>
        readdir(dirname(replayFile(result.value))).catch(() => []),
      )
      expect(files).toEqual([])
      yield* removeArtifacts(result.value)
    }),
  )

  it.live("deduplicates content-addressed frames and skips shots for video-backed hosts", () =>
    Effect.gen(function* () {
      const result = yield* OpenCodeDriver.useReport(
        {
          hosts: { alice: tui() },
          opencode: { command: fakeOpenCode },
        },
        (ctx) =>
          Effect.gen(function* () {
            yield* ctx.hosts.alice.submit("hello")
            yield* ctx.hosts.alice.waitFor("hello")
            yield* ctx.act({
              host: "alice",
              op: "arrow",
              args: { direction: "down" },
            })
            yield* ctx.hosts.alice.waitFor("hello")
            return ctx.artifacts
          }),
        { export: ["replay"] },
      )
      const { replay, archive } = yield* readRecordedReplay(result.value)
      expect(replay.steps).toHaveLength(2)
      // Boot frame plus one step frame (the unchanged arrow frame is the same bytes).
      expect(archive.files.filter((entry) => entry.startsWith("frames/"))).toHaveLength(2)
      // Video-backed hosts keep frames/ and screenHash but render no shots/.
      expect(archive.files.filter((entry) => entry.startsWith("shots/"))).toHaveLength(0)
      expect(replay.boot.observe.alice?.screenshot).toBeUndefined()
      expect(replay.steps[0]!.observe.alice?.screenshot).toBeUndefined()
      expect(replay.steps[1]!.observe.alice?.screenshot).toBeUndefined()
      expect(archive.files).toContain("videos/alice.mp4")
      yield* removeArtifacts(result.value)
    }),
  )

  it.live("make + settle finalizes replay and reports it", () =>
    Effect.gen(function* () {
      const result = yield* Effect.scoped(
        Effect.gen(function* () {
          const driver = yield* OpenCodeDriver.make({
            hosts: { alice: tui() },
            export: ["replay"],
            opencode: { command: fakeOpenCode },
          })
          yield* driver.hosts.alice.submit("hello")
          yield* driver.hosts.alice.waitFor("hello")
          return {
            artifacts: driver.artifacts,
            report: yield* driver.settle(),
          }
        }),
      )
      expect(result.report.replay).toBe(replayFile(result.artifacts))
      const { replay } = yield* readRecordedReplay(result.artifacts)
      expect(replay.outcome).toEqual({ status: "pass" })
      expect(replay.steps).toHaveLength(1)
      yield* removeArtifacts(result.artifacts)
    }),
  )

  it.live("writes a replay archive when startup fails after the recorder is created", () =>
    Effect.gen(function* () {
      let artifacts = ""
      const failingHost: Host<unknown, EmptyOps, EmptyOps, EmptyOps> = {
        kind: "service",
        open: "auto",
        lifecycle: false,
        start: (ctx) => {
          artifacts = ctx.instance.artifacts
          return Effect.fail(
            new HostError({
              host: ctx.hostId,
              reason: "start-failed",
              message: "startup boom",
            }),
          )
        },
        act: () => Effect.die(new Error("failing host has no ops")),
        stop: () => Effect.void,
        queries: () => ({}),
        helpers: () => ({}),
      }
      const failure = yield* OpenCodeDriver.useReport(
        {
          hosts: { bad: failingHost },
          opencode: { command: fakeOpenCode },
        },
        () => Effect.void,
        { export: ["replay"] },
      ).pipe(Effect.flip)
      expect(failure).toMatchObject({
        _tag: "HostError",
        reason: "start-failed",
      })
      expect(artifacts).not.toBe("")
      const { replay } = yield* readRecordedReplay(artifacts)
      expect(replay.outcome.status).toBe("fail")
      expect(replay.outcome.failure).toMatchObject({
        _tag: "HostError",
        message: "startup boom",
      })
      expect(replay.steps).toEqual([])
      yield* removeArtifacts(artifacts)
    }),
  )

  it.live("captures boot after all auto hosts register even if startup reserves a step", () =>
    Effect.gen(function* () {
      const earlyHost: Host<unknown, EmptyOps, EmptyOps, EmptyOps> = {
        kind: "service",
        open: "auto",
        lifecycle: false,
        start: (ctx) =>
          Effect.gen(function* () {
            const toHostError = (cause: { readonly message: string }) =>
              new HostError({
                host: ctx.hostId,
                reason: "start-failed",
                message: cause.message,
              })
            const handle = yield* ctx.recorder
              .reserve({ host: ctx.hostId, op: "bg" })
              .pipe(Effect.mapError(toHostError))
            yield* ctx.recorder
              .complete(handle, { status: "completed" })
              .pipe(Effect.mapError(toHostError))
            return undefined
          }),
        act: () => Effect.die(new Error("early host has no ops")),
        stop: () => Effect.void,
        queries: () => ({}),
        helpers: () => ({}),
      }
      const result = yield* OpenCodeDriver.useReport(
        {
          hosts: {
            early: earlyHost,
            alice: tui(),
          },
          opencode: { command: fakeOpenCode },
        },
        (ctx) => Effect.succeed(ctx.artifacts),
        { export: ["replay"] },
      )
      const { replay } = yield* readRecordedReplay(result.value)
      expect(Object.keys(replay.boot.observe)).toEqual(["alice"])
      expect(replay.steps.map((step) => step.action)).toEqual([
        { host: "early", op: "bg" },
      ])
      expect(replay.outcome).toEqual({ status: "pass" })
      yield* removeArtifacts(result.value)
    }),
  )

  it.effect("reserves background steps in order, completes fields, records events", () =>
    Effect.gen(function* () {
      const { dir, recorder } = yield* makeUnitRecorder()
      let current = frame("boot")
      yield* recorder.register("llm", { kind: "service" })
      yield* recorder.register(
        "tui",
        { kind: "opencode-tui", surface: "terminal" },
        terminalObserve(() => current),
      )
      const imageBytes = new Uint8Array([137, 80, 78, 71, 9, 8, 7])
      yield* recorder.register(
        "gui",
        { kind: "opencode-desktop", surface: "image" },
        Effect.sync(() => ({
          kind: "image" as const,
          png: imageBytes,
          snapshot: { nodes: [] },
        })),
      )
      yield* recorder.event({ host: "tui", name: "booted", data: { n: 1 } })

      const first = yield* recorder.reserve({
        host: "llm",
        op: "respond",
        args: { call: "llm#1" },
      })
      const second = yield* recorder.reserve({
        host: "llm",
        op: "respond",
        args: { call: "llm#2" },
      })
      yield* recorder.step({ host: "tui", op: "enter" }, Effect.sync(() => "ok"))
      yield* recorder.step(
        { host: "tui", op: "click", args: { target: 1 } },
        Effect.sync(() => {
          current = frame("next")
        }),
      )
      yield* recorder.step(
        { host: "tui", op: "press", args: { key: "escape" } },
        Effect.sync(() => {
          current = frame("final")
        }),
      )
      yield* recorder.settled("waitFor done")
      yield* recorder.unregister("gui")
      yield* recorder.complete(second, {
        args: { call: "llm#2", outputs: [{ type: "text", text: "hi" }] },
        status: "completed",
        meta: { requestId: "ex_request_2" },
      })
      yield* recorder.complete(first, {
        status: "interrupted",
        error: { _tag: "AbortError", message: "stopped" },
      })
      yield* recorder.event({ host: "llm", name: "finished", data: { ok: true } })
      const path = yield* recorder.finalize({ status: "fail", failure: { message: "boom" } })
      const archive = yield* readReplay(path)
      const replay = archive.replay

      expect(replay.hosts).toEqual([
        { id: "llm", kind: "service" },
        { id: "tui", kind: "opencode-tui", surface: "terminal" },
        { id: "gui", kind: "opencode-desktop", surface: "image" },
      ])
      expect(replay.boot.events).toMatchObject([
        { host: "tui", name: "booted", data: { n: 1 } },
      ])
      expect(replay.steps.map((step) => step.action.op)).toEqual([
        "respond",
        "respond",
        "enter",
        "click",
        "press",
      ])
      expect(replay.steps[0]!.action).toEqual({
        host: "llm",
        op: "respond",
        args: { call: "llm#1" },
      })
      expect(replay.steps[0]!.meta).toMatchObject({ status: "interrupted" })
      expect(replay.steps[0]!.failures).toEqual([
        { _tag: "AbortError", message: "stopped" },
      ])
      expect(replay.steps[1]!.action).toEqual({
        host: "llm",
        op: "respond",
        args: { call: "llm#2", outputs: [{ type: "text", text: "hi" }] },
      })
      expect(replay.steps[1]!.meta).toMatchObject({
        status: "completed",
        requestId: "ex_request_2",
      })
      expect(replay.steps[0]!.observe.gui).toBeUndefined()
      expect(replay.steps[1]!.observe.gui).toBeUndefined()
      expect(replay.outcome).toEqual({
        status: "fail",
        failure: { message: "boom" },
      })
      // Only the final observation of each step gets a rendered PNG.
      const finalStep = replay.steps[4]!
      expect(finalStep.observe.tui?.screenHash).toMatch(/^sha256:/)
      expect(finalStep.observe.tui?.screenshot).toMatch(/^shots\/[0-9a-f]{64}\.png$/)
      expect(finalStep.meta).toMatchObject({ waits: ["waitFor done"] })
      expect(finalStep.events).toMatchObject([
        { host: "llm", name: "finished", data: { ok: true } },
      ])
      // The image host's content-addressed shot is written once and its sha is the screen hash.
      expect(replay.steps[2]!.observe.gui?.screenshot).toMatch(
        /^shots\/[0-9a-f]{64}\.png$/,
      )
      expect(replay.steps[2]!.observe.gui?.screenHash).toBe(
        `sha256:${basename(replay.steps[2]!.observe.gui!.screenshot!).replace(/\.png$/, "")}`,
      )
      expect(replay.steps[4]!.observe.gui!.screenshot).toBe(
        replay.steps[2]!.observe.gui!.screenshot,
      )
      // Frame files dedupe: boot (also step 1), next, final.
      expect(archive.files.filter((entry) => entry.startsWith("frames/"))).toHaveLength(3)
      expect(archive.files.filter((entry) => entry.startsWith("shots/"))).toHaveLength(4)
    }),
  )

  it.effect("settled targets the latest started background step, not the last foreground step", () =>
    Effect.gen(function* () {
      const { recorder } = yield* makeUnitRecorder()
      let current = frame("boot")
      yield* recorder.register(
        "tui",
        { kind: "opencode-tui", surface: "terminal" },
        terminalObserve(() => current),
      )
      yield* recorder.step(
        { host: "tui", op: "submit", args: { text: "hi" } },
        Effect.sync(() => {
          current = frame("submitted")
        }),
      )
      yield* recorder.reserve({
        host: "llm",
        op: "respond",
        args: { call: "llm#1" },
      })
      current = frame("answered")
      yield* recorder.settled("waitFor hi")
      const path = yield* recorder.finalize({ status: "pass" })
      const replay = yield* readReplayAt(path)
      expect(replay.steps).toHaveLength(2)
      const foreground = replay.steps[0]!
      const bg = replay.steps[1]!
      expect(foreground.action).toEqual({
        host: "tui",
        op: "submit",
        args: { text: "hi" },
      })
      expect(foreground.observe.tui?.settled).toBe(false)
      expect(foreground.observe.tui?.screenHash).toBe(screenHash(frame("submitted")))
      expect(foreground.meta).toBeUndefined()
      expect(bg.action).toMatchObject({ host: "llm", op: "respond" })
      expect(bg.observe.tui?.settled).toBe(true)
      expect(bg.observe.tui?.screenHash).toBe(screenHash(frame("answered")))
      expect(bg.meta).toMatchObject({ waits: ["waitFor hi"] })
    }),
  )

  it.effect("complete re-settles a step that was settled while it was still in flight", () =>
    Effect.gen(function* () {
      const { recorder } = yield* makeUnitRecorder()
      let current = frame("boot")
      yield* recorder.register(
        "tui",
        { kind: "opencode-tui", surface: "terminal" },
        terminalObserve(() => current),
      )
      const background = yield* recorder.reserve({
        host: "llm",
        op: "respond",
        args: { call: "llm#1" },
      })
      current = frame("mid-stream")
      yield* recorder.settled("waitFor answer")
      current = frame("final answer")
      yield* recorder.complete(background, {
        args: { call: "llm#1", outputs: [{ type: "text", text: "hi" }] },
        status: "completed",
      })
      const path = yield* recorder.finalize({ status: "pass" })
      const replay = yield* readReplayAt(path)
      expect(replay.steps).toHaveLength(1)
      const step = replay.steps[0]!
      expect(step.action).toEqual({
        host: "llm",
        op: "respond",
        args: { call: "llm#1", outputs: [{ type: "text", text: "hi" }] },
      })
      expect(step.meta).toMatchObject({
        status: "completed",
        waits: ["waitFor answer"],
      })
      expect(step.observe.tui?.settled).toBe(true)
      expect(step.observe.tui?.screenHash).toBe(screenHash(frame("final answer")))
      expect(step.observe.tui?.screenshot).toMatch(/^shots\/[0-9a-f]{64}\.png$/)
    }),
  )

  it.effect("attaches events emitted during a foreground apply to that step", () =>
    Effect.gen(function* () {
      const { recorder } = yield* makeUnitRecorder()
      let current = frame("boot")
      yield* recorder.register(
        "tui",
        { kind: "opencode-tui", surface: "terminal" },
        terminalObserve(() => current),
      )
      yield* recorder.event({ host: "tui", name: "booted" })
      const background = yield* recorder.reserve({
        host: "llm",
        op: "respond",
        args: { call: "llm#1" },
      })
      yield* recorder.step(
        { host: "tui", op: "submit", args: { text: "hi" } },
        Effect.gen(function* () {
          yield* recorder.event({
            host: "llm",
            name: "title",
            data: { title: "Hi" },
          })
          current = frame("submitted")
        }),
      )
      yield* recorder.event({ host: "llm", name: "finished" })
      yield* recorder.complete(background, { status: "completed" })
      const path = yield* recorder.finalize({ status: "pass" })
      const replay = yield* readReplayAt(path)

      expect(replay.steps[0]!.action.host).toBe("llm")
      expect(replay.steps[0]!.events).toBeUndefined()
      expect(replay.boot.events).toMatchObject([{ host: "tui", name: "booted" }])
      const foreground = replay.steps[1]!
      expect(foreground.action).toMatchObject({ host: "tui", op: "submit" })
      expect(foreground.events).toMatchObject([
        { host: "llm", name: "title", data: { title: "Hi" } },
        { host: "llm", name: "finished" },
      ])
    }),
  )

  it.effect("records settled description in boot meta before the first step", () =>
    Effect.gen(function* () {
      const { recorder } = yield* makeUnitRecorder()
      yield* recorder.register(
        "tui",
        { kind: "opencode-tui", surface: "terminal" },
        terminalObserve(() => frame("boot")),
      )
      yield* recorder.settled("waitFor greeting")
      const path = yield* recorder.finalize({ status: "pass" })
      const replay = yield* readReplayAt(path)
      expect(replay.steps).toEqual([])
      expect(replay.boot.meta).toMatchObject({ waits: ["waitFor greeting"] })
      expect(replay.boot.observe.tui?.settled).toBe(true)
    }),
  )

  it.effect("attributes failedStep only to the step whose failure escaped", () =>
    Effect.gen(function* () {
      const { recorder } = yield* makeUnitRecorder()
      yield* recorder.register("tui", { kind: "opencode-tui", surface: "terminal" })
      const caught = yield* recorder
        .step({ host: "tui", op: "click", args: { target: 1 } }, Effect.fail(new Error("caught")))
        .pipe(Effect.flip)
      expect(caught).toBeInstanceOf(Error)
      const uncaughtError = new Error("uncaught")
      const failed = yield* Effect.exit(
        recorder.step(
          { host: "tui", op: "press", args: { key: "escape" } },
          Effect.fail(uncaughtError),
        ),
      )
      if (Exit.isSuccess(failed))
        return yield* Effect.die(new Error("step unexpectedly succeeded"))
      const path = yield* recorder.finalize({
        status: "fail",
        failure: uncaughtError,
        cause: failed.cause,
      })
      const replay = yield* readReplayAt(path)
      expect(replay.outcome).toMatchObject({
        status: "fail",
        failedStep: 1,
      })

      const unrelatedPath = yield* recorder.finalize()
      expect(unrelatedPath).toBe(path)
    }),
  )

  it.effect("surfaces ReplayStore write failures as typed errors without masking apply failures", () =>
    Effect.gen(function* () {
      const dir = yield* makeTempDir()
      const store = yield* ReplayStore.make(dir, {
        id: "unit-2",
        source: { tool: "drive", version: "3.0.0" },
        hosts: [],
      })
      let failWrites = false
      const diskError = new ReplayStoreError({
        operation: "replay.writeFrame",
        message: "disk full",
      })
      const failingStore: ReplayStoreService = {
        ...store,
        writeFrame: (captured) =>
          failWrites ? Effect.fail(diskError) : store.writeFrame(captured),
      }
      const recorder = yield* ReplayRecorder.make(failingStore)
      yield* recorder.register(
        "tui",
        { kind: "opencode-tui", surface: "terminal" },
        terminalObserve(() => frame("boot")),
      )
      yield* recorder.captureBoot()
      failWrites = true

      const typed = yield* recorder
        .step({ host: "tui", op: "submit", args: { text: "hi" } }, Effect.succeed("ok"))
        .pipe(Effect.flip)
      expect(typed).toBeInstanceOf(ReplayStoreError)
      expect(typed).toMatchObject({
        _tag: "ReplayStoreError",
        operation: "replay.writeFrame",
        message: "disk full",
      })

      const applyError = new Error("apply boom")
      const failed = yield* Effect.exit(
        recorder.step(
          { host: "tui", op: "click", args: { target: 1 } },
          Effect.fail(applyError),
        ),
      )
      if (Exit.isSuccess(failed))
        return yield* Effect.die(new Error("step unexpectedly succeeded"))
      const failures = failed.cause.reasons
        .filter(Cause.isFailReason)
        .map((reason) => reason.error)
      expect(failures).toContain(applyError)
      expect(failures).toContainEqual(
        expect.objectContaining({
          _tag: "ReplayStoreError",
          operation: "replay.writeFrame",
        }),
      )
      const path = yield* recorder.finalize({
        status: "fail",
        failure: applyError,
        cause: failed.cause,
      })
      const replay = yield* readReplayAt(path)
      expect(replay.steps).toHaveLength(2)
      expect(replay.steps[0]!.action).toMatchObject({
        host: "tui",
        op: "submit",
        args: { text: "hi" },
      })
      expect(replay.steps[1]!.action).toMatchObject({
        host: "tui",
        op: "click",
        args: { target: 1 },
      })
      expect(replay.steps[1]!.failures?.[0]).toMatchObject({
        message: "apply boom",
      })
      expect(replay.outcome.failedStep).toBe(1)
    }),
  )

  it.effect("reserve blocked flushing frames still settles its own step, not the foreground step", () =>
    Effect.gen(function* () {
      const dir = yield* makeTempDir()
      const baseStore = yield* ReplayStore.make(dir, {
        id: "unit-f1",
        source: { tool: "drive", version: "3.0.0" },
        hosts: [],
      })
      const renderStarted = yield* Deferred.make<void>()
      const releaseRender = yield* Deferred.make<void>()
      const store: ReplayStoreService = {
        ...baseStore,
        renderShot: (captured) =>
          Effect.gen(function* () {
            yield* Deferred.succeed(renderStarted, undefined)
            yield* Deferred.await(releaseRender)
            return yield* baseStore.renderShot(captured)
          }),
      }
      const recorder = yield* ReplayRecorder.make(store)
      let current = frame("boot")
      yield* recorder.register(
        "tui",
        { kind: "opencode-tui", surface: "terminal" },
        terminalObserve(() => current),
      )
      yield* recorder.step(
        { host: "tui", op: "submit", args: { text: "hi" } },
        Effect.sync(() => {
          current = frame("submitted")
        }),
      )
      current = frame("answered")
      const reserving = yield* recorder
        .reserve({
          host: "llm",
          op: "respond",
          args: { call: "llm#1" },
        })
        .pipe(Effect.forkChild)
      yield* Deferred.await(renderStarted)
      const settling = yield* recorder
        .settled("waitFor answer")
        .pipe(Effect.forkChild)
      yield* Effect.yieldNow
      yield* Effect.yieldNow
      yield* Deferred.succeed(releaseRender, undefined)
      yield* Fiber.join(reserving)
      yield* Fiber.join(settling)
      const path = yield* recorder.finalize({ status: "pass" })
      const replay = yield* readReplayAt(path)
      expect(replay.steps.map((step) => step.action)).toEqual([
        { host: "tui", op: "submit", args: { text: "hi" } },
        { host: "llm", op: "respond", args: { call: "llm#1" } },
      ])
      expect(replay.steps[0]!.observe.tui?.settled).toBe(false)
      expect(replay.steps[1]!.observe.tui?.settled).toBe(true)
      expect(replay.steps[1]!.observe.tui?.screenHash).toBe(
        screenHash(frame("answered")),
      )
      expect(replay.steps[1]!.meta).toMatchObject({
        waits: ["waitFor answer"],
      })
    }),
  )

  it.effect("settles overlapping background steps without re-settling one that already settled", () =>
    Effect.gen(function* () {
      const { recorder } = yield* makeUnitRecorder()
      let current = frame("boot")
      yield* recorder.register(
        "tui",
        { kind: "opencode-tui", surface: "terminal" },
        terminalObserve(() => current),
      )
      const first = yield* recorder.reserve({
        host: "llm",
        op: "respond",
        args: { call: "llm#1" },
      })
      const second = yield* recorder.reserve({
        host: "llm",
        op: "respond",
        args: { call: "llm#2" },
      })
      current = frame("answer 2")
      yield* recorder.complete(second, { status: "completed" })
      current = frame("settled 2")
      yield* recorder.settled("waitFor answer 2")
      current = frame("answer 1")
      yield* recorder.complete(first, { status: "completed" })
      current = frame("settled 1")
      yield* recorder.settled("waitFor answer 1")
      const path = yield* recorder.finalize({ status: "pass" })
      const replay = yield* readReplayAt(path)
      expect(replay.steps.map((step) => step.action.args)).toEqual([
        { call: "llm#1" },
        { call: "llm#2" },
      ])
      const one = replay.steps[0]!
      const two = replay.steps[1]!
      expect(one.observe.tui?.settled).toBe(true)
      expect(one.observe.tui?.screenHash).toBe(screenHash(frame("settled 1")))
      expect(one.meta).toMatchObject({ waits: ["waitFor answer 1"] })
      expect(two.observe.tui?.settled).toBe(true)
      expect(two.observe.tui?.screenHash).toBe(screenHash(frame("settled 2")))
      expect(two.meta).toMatchObject({ waits: ["waitFor answer 2"] })
    }),
  )

  it.effect("settled prefers a completed background step over a newer in-flight one", () =>
    Effect.gen(function* () {
      const { recorder } = yield* makeUnitRecorder()
      let current = frame("boot")
      yield* recorder.register(
        "tui",
        { kind: "opencode-tui", surface: "terminal" },
        terminalObserve(() => current),
      )
      yield* recorder.step(
        { host: "tui", op: "submit", args: { text: "hi" } },
        Effect.sync(() => {
          current = frame("submitted")
        }),
      )
      current = frame("answer 1")
      const first = yield* recorder.reserve({
        host: "llm",
        op: "respond",
        args: { call: "llm#1" },
      })
      yield* recorder.complete(first, {
        args: { call: "llm#1", outputs: [{ type: "text", text: "hi" }] },
        status: "completed",
      })
      yield* recorder.reserve({
        host: "llm",
        op: "respond",
        args: { call: "llm#2" },
      })
      current = frame("streaming 2")
      yield* recorder.settled("waitFor hi")
      const path = yield* recorder.finalize({ status: "pass" })
      const replay = yield* readReplayAt(path)
      expect(replay.steps.map((step) => step.action.op)).toEqual([
        "submit",
        "respond",
        "respond",
      ])
      expect(replay.steps[0]!.observe.tui?.settled).toBe(false)
      const completed = replay.steps[1]!
      expect(completed.observe.tui?.settled).toBe(true)
      expect(completed.observe.tui?.screenHash).toBe(
        screenHash(frame("streaming 2")),
      )
      expect(completed.meta).toMatchObject({
        status: "completed",
        waits: ["waitFor hi"],
      })
      const inFlight = replay.steps[2]!
      expect(inFlight.observe.tui).toBeUndefined()
      expect(inFlight.meta).toBeUndefined()
    }),
  )

  it.effect("appends foreground steps before apply so replay steps stay in start order", () =>
    Effect.gen(function* () {
      const { recorder } = yield* makeUnitRecorder()
      let current = frame("boot")
      yield* recorder.register(
        "tui",
        { kind: "opencode-tui", surface: "terminal" },
        terminalObserve(() => current),
      )
      yield* recorder.step(
        { host: "tui", op: "submit", args: { text: "hi" } },
        Effect.gen(function* () {
          current = frame("submitted")
          const background = yield* recorder.reserve({
            host: "llm",
            op: "respond",
            args: { call: "llm#1" },
          })
          yield* recorder.complete(background, {
            args: { call: "llm#1", outputs: [{ type: "text", text: "hi" }] },
            status: "completed",
          })
        }),
      )
      const path = yield* recorder.finalize({ status: "pass" })
      const replay = yield* readReplayAt(path)
      expect(replay.steps.map((step) => step.action.op)).toEqual([
        "submit",
        "respond",
      ])
      expect(replay.steps[0]!.action).toEqual({
        host: "tui",
        op: "submit",
        args: { text: "hi" },
      })
      expect(replay.steps[0]!.observe.tui?.screenHash).toBe(
        screenHash(frame("submitted")),
      )
      expect(replay.steps[1]!.action).toEqual({
        host: "llm",
        op: "respond",
        args: { call: "llm#1", outputs: [{ type: "text", text: "hi" }] },
      })
    }),
  )

  it.effect("settled merges per-host observations when one host capture fails", () =>
    Effect.gen(function* () {
      const { recorder } = yield* makeUnitRecorder()
      let currentAlice = frame("alice boot")
      let currentBob = frame("bob boot")
      let bobFails = false
      yield* recorder.register(
        "alice",
        { kind: "opencode-tui", surface: "terminal" },
        terminalObserve(() => currentAlice),
      )
      yield* recorder.register(
        "bob",
        { kind: "opencode-tui", surface: "terminal" },
        Effect.sync(() => {
          if (bobFails) throw new Error("bob capture failed")
          return { kind: "terminal" as const, frame: currentBob }
        }),
      )
      yield* recorder.captureBoot()
      yield* recorder.step(
        { host: "alice", op: "submit", args: { text: "hi" } },
        Effect.sync(() => {
          currentAlice = frame("alice submitted")
          currentBob = frame("bob submitted")
        }),
      )
      bobFails = true
      currentAlice = frame("alice settled")
      yield* recorder.settled("waitFor ready")
      const path = yield* recorder.finalize({ status: "pass" })
      const replay = yield* readReplayAt(path)
      const step = replay.steps[0]!
      expect(step.observe.alice?.settled).toBe(true)
      expect(step.observe.alice?.screenHash).toBe(
        screenHash(frame("alice settled")),
      )
      expect(step.observe.bob?.screenHash).toBe(
        screenHash(frame("bob submitted")),
      )
      expect(step.observe.bob?.settled).toBe(false)
      expect(step.meta).toMatchObject({ waits: ["waitFor ready"] })
    }),
  )

  it.effect("settled does not mark a step settled when every capture fails", () =>
    Effect.gen(function* () {
      const { recorder } = yield* makeUnitRecorder()
      let current = frame("boot")
      let fails = false
      yield* recorder.register(
        "tui",
        { kind: "opencode-tui", surface: "terminal" },
        Effect.sync(() => {
          if (fails) throw new Error("capture failed")
          return { kind: "terminal" as const, frame: current }
        }),
      )
      yield* recorder.captureBoot()
      const background = yield* recorder.reserve({
        host: "llm",
        op: "respond",
        args: { call: "llm#1" },
      })
      fails = true
      current = frame("answered")
      yield* recorder.settled("waitFor answered")
      fails = false
      yield* recorder.complete(background, {
        args: { call: "llm#1", outputs: [{ type: "text", text: "answered" }] },
        status: "completed",
      })
      const path = yield* recorder.finalize({ status: "pass" })
      const replay = yield* readReplayAt(path)
      const step = replay.steps[0]!
      expect(step.observe.tui?.screenHash).toBe(
        screenHash(frame("answered")),
      )
      expect(step.observe.tui?.settled).toBe(false)
      expect(step.meta).toMatchObject({
        status: "completed",
        waits: ["waitFor answered"],
      })
    }),
  )

  it.effect("settled before the first step captures boot once", () =>
    Effect.gen(function* () {
      const { recorder } = yield* makeUnitRecorder()
      let captures = 0
      yield* recorder.register(
        "tui",
        { kind: "opencode-tui", surface: "terminal" },
        Effect.sync(() => {
          captures += 1
          return { kind: "terminal" as const, frame: frame("boot") }
        }),
      )
      yield* recorder.settled("waitFor greeting")
      const path = yield* recorder.finalize({ status: "pass" })
      const replay = yield* readReplayAt(path)
      expect(captures).toBe(1)
      expect(replay.steps).toEqual([])
      expect(replay.boot.meta).toMatchObject({ waits: ["waitFor greeting"] })
      expect(replay.boot.observe.tui?.settled).toBe(true)
    }),
  )

  it.effect("tui waitFor captures its cutoff when the wait begins", () =>
    Effect.gen(function* () {
      const { recorder } = yield* makeUnitRecorder()
      let current = frame("boot")
      yield* recorder.register(
        "alice",
        { kind: "opencode-tui", surface: "terminal" },
        terminalObserve(() => current),
      )
      const started = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const fakeUi = {
        waitFor: () =>
          Effect.gen(function* () {
            yield* Deferred.succeed(started, undefined)
            yield* Deferred.await(release)
            return {} as Frontend.State
          }),
      } as unknown as TuiInstance["ui"]
      const instance = {
        hostId: "alice",
        ui: fakeUi,
      } as unknown as TuiInstance
      const queries = tui().queries(instance, {
        settled: (description) => recorder.settled(description),
      })
      yield* recorder.step(
        { host: "alice", op: "submit", args: { text: "hi" } },
        Effect.sync(() => {
          current = frame("submitted")
        }),
      )
      const waiting = yield* queries.waitFor("ready").pipe(Effect.forkChild)
      yield* Deferred.await(started)
      yield* recorder.step(
        { host: "bob", op: "press", args: { key: "escape" } },
        Effect.sync(() => {
          current = frame("pressed")
        }),
      )
      yield* Deferred.succeed(release, undefined)
      yield* Fiber.join(waiting)
      const path = yield* recorder.finalize({ status: "pass" })
      const replay = yield* readReplayAt(path)
      expect(replay.steps.map((step) => step.action.op)).toEqual([
        "submit",
        "press",
      ])
      expect(replay.steps[0]!.observe.alice?.settled).toBe(true)
      expect(replay.steps[0]!.meta).toMatchObject({ waits: ["waitFor ready"] })
      expect(replay.steps[1]!.observe.alice?.settled).toBe(false)
      expect(replay.steps[1]!.meta).toBeUndefined()
    }),
  )

  it.effect("gui waitFor captures its cutoff when the wait begins", () =>
    Effect.gen(function* () {
      const { recorder } = yield* makeUnitRecorder()
      let current = frame("boot")
      yield* recorder.register(
        "alice",
        { kind: "opencode-desktop", surface: "image" },
        terminalObserve(() => current),
      )
      const started = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const fakeUi = {
        waitFor: () =>
          Effect.gen(function* () {
            yield* Deferred.succeed(started, undefined)
            yield* Deferred.await(release)
            return {} as Frontend.State
          }),
      } as unknown as GuiInstance["ui"]
      const instance = {
        hostId: "alice",
        ui: fakeUi,
      } as unknown as GuiInstance
      const queries = gui().queries(instance, {
        settled: (description) => recorder.settled(description),
      })
      yield* recorder.step(
        { host: "alice", op: "submit", args: { text: "hi" } },
        Effect.sync(() => {
          current = frame("submitted")
        }),
      )
      const waiting = yield* queries.waitFor("ready").pipe(Effect.forkChild)
      yield* Deferred.await(started)
      yield* recorder.step(
        { host: "bob", op: "press", args: { key: "escape" } },
        Effect.sync(() => {
          current = frame("pressed")
        }),
      )
      yield* Deferred.succeed(release, undefined)
      yield* Fiber.join(waiting)
      const path = yield* recorder.finalize({ status: "pass" })
      const replay = yield* readReplayAt(path)
      expect(replay.steps.map((step) => step.action.op)).toEqual([
        "submit",
        "press",
      ])
      expect(replay.steps[0]!.observe.alice?.settled).toBe(true)
      expect(replay.steps[0]!.meta).toMatchObject({ waits: ["waitFor ready"] })
      expect(replay.steps[1]!.observe.alice?.settled).toBe(false)
      expect(replay.steps[1]!.meta).toBeUndefined()
    }),
  )

  it.live("records resolved element identity alongside numeric click and focus targets", () =>
    Effect.gen(function* () {
      const result = yield* OpenCodeDriver.useReport(
        {
          hosts: { alice: tui() },
          opencode: { command: fakeOpenCode },
        },
        (ctx) =>
          Effect.gen(function* () {
            yield* ctx.act({
              host: "alice",
              op: "focus",
              args: { target: 1 },
            })
            yield* ctx.act({
              host: "alice",
              op: "click",
              args: { target: 1, position: { x: 2, y: 3 } },
            })
            return ctx.artifacts
          }),
        { export: ["replay"] },
      )
      const { replay } = yield* readRecordedReplay(result.value)
      expect(replay.steps.map((step) => step.action)).toEqual([
        {
          host: "alice",
          op: "focus",
          args: {
            target: 1,
            resolved: { id: "prompt", role: "textbox", label: "Prompt" },
          },
        },
        {
          host: "alice",
          op: "click",
          args: {
            target: 1,
            position: { x: 2, y: 3 },
            resolved: { id: "prompt", role: "textbox", label: "Prompt" },
          },
        },
      ])
      yield* removeArtifacts(result.value)
    }),
  )

  it.live("defaults tuiConfig.animations off when replay is exported", () =>
    Effect.gen(function* () {
      const readCli = (artifacts: string) =>
        Effect.promise(() =>
          readFile(join(artifacts, "files", ".opencode", "cli.json"), "utf8").then(
            JSON.parse,
          ),
        )
      const defaulted = yield* OpenCodeDriver.useReport(
        {
          keepArtifacts: true,
          hosts: { alice: tui() },
          opencode: { command: fakeOpenCode },
        },
        (ctx) => Effect.succeed(ctx.artifacts),
        { export: ["replay"] },
      )
      expect((yield* readCli(defaulted.value)).animations).toBe(false)
      yield* removeArtifacts(defaulted.value)

      const explicit = yield* OpenCodeDriver.useReport(
        {
          keepArtifacts: true,
          tuiConfig: { animations: true },
          hosts: { alice: tui() },
          opencode: { command: fakeOpenCode },
        },
        (ctx) => Effect.succeed(ctx.artifacts),
        { export: ["replay"] },
      )
      expect((yield* readCli(explicit.value)).animations).toBe(true)
      yield* removeArtifacts(explicit.value)

      const noExport = yield* OpenCodeDriver.useReport(
        {
          keepArtifacts: true,
          hosts: { alice: tui() },
          opencode: { command: fakeOpenCode },
        },
        (ctx) => Effect.succeed(ctx.artifacts),
      )
      expect((yield* readCli(noExport.value)).animations).toBeUndefined()
      yield* removeArtifacts(noExport.value)
    }),
  )

  it.effect("records videoAtMs on video-backed hosts, skips their shots, and attaches videos", () =>
    Effect.gen(function* () {
      const dir = yield* makeTempDir()
      let now = 1000
      const store = yield* ReplayStore.make(dir, {
        id: "video-unit",
        source: { tool: "drive", version: "3.0.0" },
        hosts: [],
      })
      const recorder = yield* ReplayRecorder.make(store, { nowMs: () => now })
      let current = frame("boot")
      yield* recorder.register(
        "tui",
        { kind: "opencode-tui", surface: "terminal" },
        terminalObserve(() => current),
      )
      const imageBytes = new Uint8Array([137, 80, 78, 71, 1, 2, 3])
      yield* recorder.register(
        "gui",
        { kind: "opencode-desktop", surface: "image" },
        Effect.sync(() => ({ kind: "image" as const, png: imageBytes })),
      )
      yield* recorder.register(
        "plain",
        { kind: "opencode-tui", surface: "terminal" },
        terminalObserve(() => frame("plain")),
      )
      yield* recorder.markVideoStart("tui")
      yield* recorder.markVideoStart("gui")
      yield* recorder.captureBoot()
      now = 1250
      yield* recorder.step(
        { host: "tui", op: "submit", args: { text: "hi" } },
        Effect.sync(() => {
          current = frame("changed")
        }),
      )
      now = 1500
      yield* recorder.settled("waitFor hi")
      const tuiMp4 = join(dir, "tui.mp4")
      const guiMp4 = join(dir, "gui.mp4")
      yield* Effect.promise(async () => {
        await writeFile(tuiMp4, new Uint8Array([1, 2, 3]))
        await writeFile(guiMp4, new Uint8Array([4, 5, 6]))
      })
      const path = yield* recorder.finalize({
        status: "pass",
        videos: [
          { file: tuiMp4, host: "tui", mime: "video/mp4" },
          { file: guiMp4, host: "gui", mime: "video/mp4", durationMs: 500 },
        ],
      })
      const archive = yield* readReplay(path)
      const replay = archive.replay

      expect(replay.boot.observe.tui?.videoAtMs).toBe(0)
      expect(replay.boot.observe.gui?.videoAtMs).toBe(0)
      expect(replay.boot.observe.tui?.screenshot).toBeUndefined()
      expect(replay.boot.observe.gui?.screenshot).toBeUndefined()
      expect(replay.boot.observe.plain?.videoAtMs).toBeUndefined()
      expect(replay.boot.observe.plain?.screenshot).toBeDefined()

      const step = replay.steps[0]!
      expect(step.observe.tui?.videoAtMs).toBe(500)
      expect(step.observe.gui?.videoAtMs).toBe(500)
      expect(step.observe.tui?.settled).toBe(true)
      expect(step.observe.tui?.screenshot).toBeUndefined()
      expect(step.observe.gui?.screenshot).toBeUndefined()
      expect(step.observe.gui?.screenHash).toBe(imageHash(imageBytes))
      expect(archive.files.filter((entry) => entry.startsWith("shots/"))).toHaveLength(1)
      expect(archive.files).toContain("videos/tui.mp4")
      expect(archive.files).toContain("videos/gui.mp4")
      expect(replay.videos).toEqual([
        {
          host: "tui",
          path: "videos/tui.mp4",
          mime: "video/mp4",
          tStartNs: "0",
        },
        {
          host: "gui",
          path: "videos/gui.mp4",
          mime: "video/mp4",
          tStartNs: "0",
          durationMs: 500,
        },
      ])
    }),
  )

  it.effect("tracks each recording generation across host restarts", () =>
    Effect.gen(function* () {
      const dir = yield* makeTempDir()
      let now = 0
      const store = yield* ReplayStore.make(dir, {
        id: "restart-unit",
        source: { tool: "drive", version: "3.0.0" },
        hosts: [],
      })
      const recorder = yield* ReplayRecorder.make(store, { nowMs: () => now })
      let current = frame("alice first")
      const observe = terminalObserve(() => current)

      now = 1000
      const firstStart = yield* recorder.markVideoStart("alice")
      expect(firstStart).toBe("1000000000")
      yield* recorder.register(
        "alice",
        { kind: "opencode-tui", surface: "terminal" },
        observe,
      )
      now = 1400
      yield* recorder.captureBoot()
      now = 1500
      yield* recorder.step(
        { host: "alice", op: "submit", args: { text: "one" } },
        Effect.sync(() => {
          current = frame("alice first done")
        }),
      )
      now = 1600
      yield* recorder.unregister("alice")

      now = 2000
      const secondStart = yield* recorder.markVideoStart("alice")
      expect(secondStart).toBe("2000000000")
      yield* recorder.register(
        "alice",
        { kind: "opencode-tui", surface: "terminal" },
        observe,
      )
      now = 2200
      yield* recorder.step(
        { host: "alice", op: "enter" },
        Effect.sync(() => {
          current = frame("alice second done")
        }),
      )
      now = 2500
      yield* recorder.unregister("alice")

      const firstMp4 = join(dir, "alice-1.mp4")
      const secondMp4 = join(dir, "alice-2.mp4")
      yield* Effect.promise(async () => {
        await writeFile(firstMp4, new Uint8Array([1, 2, 3]))
        await writeFile(secondMp4, new Uint8Array([4, 5, 6]))
      })
      const path = yield* recorder.finalize({
        status: "pass",
        videos: [
          {
            file: firstMp4,
            host: "alice",
            tStartNs: firstStart,
            mime: "video/mp4",
            durationMs: 500,
          },
          {
            file: secondMp4,
            host: "alice",
            tStartNs: secondStart,
            mime: "video/mp4",
            durationMs: 300,
          },
        ],
      })
      const archive = yield* readReplay(path)
      const replay = archive.replay
      expect(replay.videos).toEqual([
        {
          host: "alice",
          path: "videos/alice.mp4",
          mime: "video/mp4",
          tStartNs: "1100000000",
          durationMs: 500,
        },
        {
          host: "alice",
          path: "videos/alice-2.mp4",
          mime: "video/mp4",
          tStartNs: "2200000000",
          durationMs: 300,
        },
      ])
      expect(replay.boot.observe.alice?.videoAtMs).toBe(300)
      expect(replay.steps[0]?.observe.alice?.videoAtMs).toBe(400)
      expect(replay.steps[1]?.observe.alice?.videoAtMs).toBe(0)
      expect(archive.files).toContain("videos/alice.mp4")
      expect(archive.files).toContain("videos/alice-2.mp4")
      expect(archive.readVideo("videos/alice.mp4")).toEqual(new Uint8Array([1, 2, 3]))
      expect(archive.readVideo("videos/alice-2.mp4")).toEqual(new Uint8Array([4, 5, 6]))
    }),
  )

  it.effect("clears the active video start on unregister so a restarted host without recording uses screenshots", () =>
    Effect.gen(function* () {
      const dir = yield* makeTempDir()
      let now = 0
      const store = yield* ReplayStore.make(dir, {
        id: "unregister-unit",
        source: { tool: "drive", version: "3.0.0" },
        hosts: [],
      })
      const recorder = yield* ReplayRecorder.make(store, { nowMs: () => now })
      let current = frame("bob first")
      const observe = terminalObserve(() => current)
      const start = yield* recorder.markVideoStart("bob")
      yield* recorder.register(
        "bob",
        { kind: "opencode-tui", surface: "terminal" },
        observe,
      )
      yield* recorder.captureBoot()
      now = 100
      yield* recorder.unregister("bob")
      now = 200
      yield* recorder.register(
        "bob",
        { kind: "opencode-tui", surface: "terminal" },
        observe,
      )
      now = 250
      yield* recorder.step(
        { host: "bob", op: "enter" },
        Effect.sync(() => {
          current = frame("bob restarted")
        }),
      )
      const mp4 = join(dir, "bob.mp4")
      yield* Effect.promise(() => writeFile(mp4, new Uint8Array([7, 8, 9])))
      const path = yield* recorder.finalize({
        status: "pass",
        videos: [{ file: mp4, host: "bob", tStartNs: start, mime: "video/mp4" }],
      })
      const archive = yield* readReplay(path)
      expect(archive.replay.boot.observe.bob?.videoAtMs).toBe(0)
      expect(archive.replay.boot.observe.bob?.screenshot).toBeUndefined()
      expect(archive.replay.steps[0]?.observe.bob?.videoAtMs).toBeUndefined()
      expect(archive.replay.steps[0]?.observe.bob?.screenshot).toMatch(/^shots\/[0-9a-f]{64}\.png$/)
    }),
  )

  it.effect("anchors a finished video start from durationMs when attaching", () =>
    Effect.gen(function* () {
      const dir = yield* makeTempDir()
      let now = 0
      const store = yield* ReplayStore.make(dir, {
        id: "anchor-unit",
        source: { tool: "drive", version: "3.0.0" },
        hosts: [],
      })
      const recorder = yield* ReplayRecorder.make(store, { nowMs: () => now })
      const imageBytes = new Uint8Array([137, 80, 78, 71, 4, 5, 6])
      now = 1000
      const start = yield* recorder.markVideoStart("gui")
      yield* recorder.register(
        "gui",
        { kind: "opencode-desktop", surface: "image" },
        Effect.sync(() => ({ kind: "image" as const, png: imageBytes })),
      )
      now = 1300
      yield* recorder.captureBoot()
      now = 1500
      yield* recorder.step(
        { host: "gui", op: "enter" },
        Effect.sync(() => undefined),
      )
      const mp4 = join(dir, "gui.mp4")
      yield* Effect.promise(() => writeFile(mp4, new Uint8Array([1, 2, 3])))
      now = 2000
      const path = yield* recorder.finalize({
        status: "pass",
        videos: [
          {
            file: mp4,
            host: "gui",
            tStartNs: start,
            mime: "video/mp4",
            durationMs: 800,
          },
        ],
      })
      const archive = yield* readReplay(path)
      expect(archive.replay.videos).toEqual([
        {
          host: "gui",
          path: "videos/gui.mp4",
          mime: "video/mp4",
          tStartNs: "1200000000",
          durationMs: 800,
        },
      ])
      expect(archive.replay.boot.observe.gui?.videoAtMs).toBe(100)
      expect(archive.replay.steps[0]?.observe.gui?.videoAtMs).toBe(300)
      expect(archive.files.some((entry) => entry.startsWith("shots/"))).toBe(false)
    }),
  )

  it.effect("strips dangling videoAtMs and falls back to shots when a video-backed host produces no video", () =>
    Effect.gen(function* () {
      const dir = yield* makeTempDir()
      let now = 0
      const store = yield* ReplayStore.make(dir, {
        id: "fallback-unit",
        source: { tool: "drive", version: "3.0.0" },
        hosts: [],
      })
      const recorder = yield* ReplayRecorder.make(store, { nowMs: () => now })
      let current = frame("tui boot")
      yield* recorder.markVideoStart("gui")
      yield* recorder.markVideoStart("tui")
      yield* recorder.register(
        "gui",
        { kind: "opencode-desktop", surface: "image" },
        Effect.sync(() => ({ kind: "image" as const, png: new Uint8Array([137, 80, 78, 71, 1]) })),
      )
      yield* recorder.register(
        "tui",
        { kind: "opencode-tui", surface: "terminal" },
        terminalObserve(() => current),
      )
      now = 100
      yield* recorder.captureBoot()
      now = 200
      yield* recorder.step(
        { host: "tui", op: "enter" },
        Effect.sync(() => {
          current = frame("tui after")
        }),
      )
      now = 300
      const path = yield* recorder.finalize({ status: "fail", failure: { message: "crashed" } })
      const archive = yield* readReplay(path)
      expect(archive.replay.videos).toBeUndefined()
      expect(archive.replay.boot.observe.gui?.videoAtMs).toBeUndefined()
      expect(archive.replay.boot.observe.gui?.screenshot).toMatch(/^shots\/[0-9a-f]{64}\.png$/)
      expect(archive.replay.boot.observe.tui?.videoAtMs).toBeUndefined()
      expect(archive.replay.boot.observe.tui?.screenshot).toMatch(/^shots\/[0-9a-f]{64}\.png$/)
      expect(archive.replay.steps[0]?.observe.gui?.videoAtMs).toBeUndefined()
      expect(archive.replay.steps[0]?.observe.gui?.screenshot).toMatch(/^shots\/[0-9a-f]{64}\.png$/)
      expect(archive.replay.steps[0]?.observe.tui?.videoAtMs).toBeUndefined()
      expect(archive.replay.steps[0]?.observe.tui?.screenshot).toMatch(/^shots\/[0-9a-f]{64}\.png$/)
      expect(archive.files.some((entry) => entry.startsWith("shots/"))).toBe(true)
    }),
  )
})
