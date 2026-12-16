import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { isAbsolute, join } from "node:path"
import type { Terminal } from "../../src/client/protocol.js"
import {
  decodeReplay,
  ReplayStore,
  type Boot,
  type Host,
  type Outcome,
  type Step,
  type StepPatch,
} from "../../src/replay/index.js"

function frame(text = "hello"): Terminal.CapturedFrame {
  return {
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
  }
}

function makeTempDir() {
  return Effect.acquireRelease(
    Effect.promise(() => mkdtemp(join(tmpdir(), "drive-replay-"))),
    (dir) => Effect.promise(() => rm(dir, { recursive: true, force: true })),
  )
}

const source = { tool: "drive", version: "3.0.0", script: "test.ts" } as const
const hosts = [
  { id: "tui", kind: "opencode-tui", surface: "terminal" },
] as const

function step(label: string, observation: Step["observe"] = {}): Step {
  return {
    action: { host: "tui", op: "enter" },
    label,
    observe: observation,
  }
}

describe("ReplayStore", () => {
  it.effect("writes a frame once and finalizes a decodable replay", () =>
    Effect.gen(function* () {
      const dir = yield* makeTempDir()
      const store = yield* ReplayStore.make(dir, { id: "run-1", source, hosts })
      const [first, second] = yield* Effect.all(
        [store.writeFrame(frame()), store.writeFrame(frame())],
        { concurrency: "unbounded" },
      )
      expect(first).toBe(second)
      expect(first).toMatch(/^frames\/[0-9a-f]{64}\.json$/)
      expect(yield* Effect.promise(() => readdir(join(dir, "frames")))).toHaveLength(1)
      const stored = JSON.parse(yield* Effect.promise(() => Bun.file(join(dir, first)).text()))
      expect(stored.format).toBe("opencode-terminal-frame-v1")
      expect(stored.cols).toBe(5)

      yield* store.setBoot({ observe: { tui: { frame: first, settled: true } } })
      yield* store.appendStep(step("one", { tui: { frame: first, settled: false } }))
      yield* store.updateStep(0, { observe: { tui: { frame: first, settled: true } } })
      yield* store.appendStep(step("two"))
      yield* store.setOutcome({ status: "pass" })
      const path = yield* store.finalize()
      expect(isAbsolute(path)).toBe(true)
      expect(path.endsWith("replay.json")).toBe(true)
      const contents = JSON.parse(yield* Effect.promise(() => Bun.file(path).text()))
      const replay = yield* decodeReplay(contents)
      expect(replay.id).toBe("run-1")
      expect(replay.hosts).toEqual([...hosts])
      expect(replay.boot.observe.tui?.frame).toBe(first)
      expect(replay.steps.map((item) => item.label)).toEqual(["one", "two"])
      expect(replay.steps[0]?.observe.tui?.settled).toBe(true)
      expect(yield* Effect.promise(() => readdir(dir))).not.toContainEqual(expect.stringContaining(".tmp"))
    }),
  )

  it.effect("writes shots once and renders terminal frames to PNG", () =>
    Effect.gen(function* () {
      const dir = yield* makeTempDir()
      const store = yield* ReplayStore.make(dir, { id: "run-2", source, hosts })
      const bytes = new Uint8Array([137, 80, 78, 71, 1, 2, 3])
      const shot = yield* store.writeShot(bytes, "png")
      expect(shot).toBe(yield* store.writeShot(bytes, ".png"))
      expect(shot).toMatch(/^shots\/[0-9a-f]{64}\.png$/)
      expect(yield* Effect.promise(() => readdir(join(dir, "shots")))).toHaveLength(1)

      const rendered = yield* store.renderShot(frame("ok"))
      expect(rendered).toMatch(/^shots\/[0-9a-f]{64}\.png$/)
      const png = yield* Effect.promise(() => Bun.file(join(dir, rendered)).bytes())
      expect(Array.from(png.slice(0, 4))).toEqual([137, 80, 78, 71])
    }),
  )

  it.effect("keeps concurrent appends consistent and in assigned order", () =>
    Effect.gen(function* () {
      const dir = yield* makeTempDir()
      const store = yield* ReplayStore.make(dir, { id: "run-3", source, hosts })
      const labels = Array.from({ length: 24 }, (_, index) => `step-${index}`)
      const results = yield* Effect.all(
        labels.map((label) =>
          store.appendStep(step(label)).pipe(Effect.map((index) => ({ label, index }))),
        ),
        { concurrency: "unbounded" },
      )
      expect(results.map((result) => result.index).sort((a, b) => a - b)).toEqual(
        labels.map((_, index) => index),
      )
      const path = yield* store.finalize()
      const replay = yield* decodeReplay(
        JSON.parse(yield* Effect.promise(() => Bun.file(path).text())),
      )
      expect(replay.steps).toHaveLength(labels.length)
      for (const result of results) {
        expect(replay.steps[result.index]?.label).toBe(result.label)
      }
      expect(new Set(replay.steps.map((item) => item.label)).size).toBe(labels.length)
    }),
  )

  it.effect("rejects updating a missing step", () =>
    Effect.gen(function* () {
      const dir = yield* makeTempDir()
      const store = yield* ReplayStore.make(dir, { id: "run-4", source, hosts })
      const result = yield* Effect.exit(store.updateStep(4, { label: "missing" }))
      expect(result._tag).toBe("Failure")
    }),
  )

  it.effect("strips undefined optional fields recursively", () =>
    Effect.gen(function* () {
      const dir = yield* makeTempDir()
      const store = yield* ReplayStore.make(dir, { id: "run-5", source, hosts })
      const boot = {
        observe: {
          tui: { frame: "frames/a.json", screenshot: undefined, settled: true },
        },
        meta: { keep: 1, drop: undefined, nested: { keep: true, drop: undefined } },
      } as unknown as Boot
      yield* store.setBoot(boot)
      yield* store.appendStep({
        action: { host: "tui", op: "submit", args: { text: "hi", dropped: undefined } },
        label: undefined,
        observe: { tui: { screenshot: undefined, frame: "frames/a.json" } },
        meta: { nested: { keep: "yes", drop: undefined }, list: [1, undefined, 2] },
      } as unknown as Step)
      const updated = yield* store.updateStep(0, {
        observe: { tui: { screenHash: "sha256:abc", screenshot: undefined } },
        events: undefined,
      } as unknown as StepPatch)
      expect("screenshot" in (updated.observe.tui ?? {})).toBe(false)
      yield* store.setOutcome({ status: "pass", failure: undefined } as unknown as Outcome)

      const path = yield* store.finalize()
      const contents = JSON.parse(yield* Effect.promise(() => Bun.file(path).text()))
      expect(contents.boot).toEqual({
        observe: { tui: { frame: "frames/a.json", settled: true } },
        meta: { keep: 1, nested: { keep: true } },
      })
      expect(contents.steps[0]).toEqual({
        action: { host: "tui", op: "submit", args: { text: "hi" } },
        observe: { tui: { screenHash: "sha256:abc" } },
        meta: { nested: { keep: "yes" }, list: [1, 2] },
      })
      expect(contents.outcome).toEqual({ status: "pass" })
      const replay = yield* decodeReplay(contents)
      expect(replay.steps).toHaveLength(1)
    }),
  )

  it.effect("upserts hosts registered after creation", () =>
    Effect.gen(function* () {
      const dir = yield* makeTempDir()
      const store = yield* ReplayStore.make(dir, { id: "run-6", source, hosts: [] })
      yield* store.upsertHost({
        id: "tui",
        kind: "opencode-tui",
        surface: "terminal",
        meta: { viewport: undefined, cols: 80 },
      } as unknown as Host)
      yield* store.upsertHost({ id: "llm", kind: "service", meta: undefined } as unknown as Host)
      yield* store.upsertHost({
        id: "tui",
        kind: "opencode-tui",
        surface: "image",
        meta: { cols: 120, nested: { keep: true, drop: undefined } },
      } as unknown as Host)

      const path = yield* store.finalize()
      const replay = yield* decodeReplay(
        JSON.parse(yield* Effect.promise(() => Bun.file(path).text())),
      )
      expect(replay.hosts).toEqual([
        {
          id: "tui",
          kind: "opencode-tui",
          surface: "image",
          meta: { cols: 120, nested: { keep: true } },
        },
        { id: "llm", kind: "service" },
      ])
    }),
  )
})
