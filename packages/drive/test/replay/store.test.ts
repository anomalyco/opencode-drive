import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { isAbsolute, join } from "node:path"
import type { Terminal } from "../../src/client/protocol.js"
import {
  decodeReplay,
  readReplay,
  readReplaySync,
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

/** Compression method per entry from the zip central directory (0 = store, 8 = deflate). */
function zipMethods(bytes: Uint8Array): Record<string, number> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let eocd = -1
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65_557); i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocd = i
      break
    }
  }
  if (eocd === -1) throw new Error("zip has no end-of-central-directory record")
  const count = view.getUint16(eocd + 10, true)
  let offset = view.getUint32(eocd + 16, true)
  const methods: Record<string, number> = {}
  for (let entry = 0; entry < count; entry++) {
    if (view.getUint32(offset, true) !== 0x02014b50)
      throw new Error(`invalid central directory entry at ${offset}`)
    const method = view.getUint16(offset + 10, true)
    const nameLength = view.getUint16(offset + 28, true)
    const extraLength = view.getUint16(offset + 30, true)
    const commentLength = view.getUint16(offset + 32, true)
    const name = new TextDecoder().decode(
      bytes.subarray(offset + 46, offset + 46 + nameLength),
    )
    methods[name] = method
    offset += 46 + nameLength + extraLength + commentLength
  }
  return methods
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
  it.effect("writes a frame once and finalizes one decodable replay zip", () =>
    Effect.gen(function* () {
      const dir = yield* makeTempDir()
      const store = yield* ReplayStore.make(dir, { id: "run-1", source, hosts })
      const [first, second] = yield* Effect.all(
        [store.writeFrame(frame()), store.writeFrame(frame())],
        { concurrency: "unbounded" },
      )
      expect(first).toBe(second)
      expect(first).toMatch(/^frames\/[0-9a-f]{64}\.json$/)

      yield* store.setBoot({ observe: { tui: { frame: first, settled: true } } })
      yield* store.appendStep(step("one", { tui: { frame: first, settled: false } }))
      yield* store.updateStep(0, { observe: { tui: { frame: first, settled: true } } })
      yield* store.appendStep(step("two"))
      yield* store.setOutcome({ status: "pass" })
      const path = yield* store.finalize()
      expect(isAbsolute(path)).toBe(true)
      expect(path.endsWith("replay-run-1.replay.zip")).toBe(true)
      expect(path).toBe(join(dir, "replay-run-1.replay.zip"))
      expect(yield* Effect.promise(() => readdir(dir))).toEqual(["replay-run-1.replay.zip"])

      const archive = yield* readReplay(path)
      expect(archive.path).toBe(path)
      expect(archive.replay.id).toBe("run-1")
      expect(archive.replay.hosts).toEqual([...hosts])
      expect(archive.replay.boot.observe.tui?.frame).toBe(first)
      expect(archive.replay.steps.map((item) => item.label)).toEqual(["one", "two"])
      expect(archive.replay.steps[0]?.observe.tui?.settled).toBe(true)
      expect(archive.files).toEqual([first, "replay.json"])
      const stored = JSON.parse(archive.readText(first)!)
      expect(stored.format).toBe("opencode-terminal-frame-v1")
      expect(stored.cols).toBe(5)

      const bytes = yield* Effect.promise(() => readFile(path))
      const fromBytes = yield* readReplay(new Uint8Array(bytes))
      expect(fromBytes.path).toBeUndefined()
      expect(fromBytes.replay).toEqual(archive.replay)
      expect(fromBytes.read(first)).toEqual(archive.read(first))
      expect(readReplaySync(new Uint8Array(bytes)).replay).toEqual(archive.replay)

      const methods = zipMethods(new Uint8Array(bytes))
      expect(methods["replay.json"]).toBe(8)
      expect(methods[first]).toBe(8)
      expect(Object.keys(methods).sort()).toEqual(archive.files)
    }),
  )

  it.effect("writes shots once, stores PNGs uncompressed, and renders frames", () =>
    Effect.gen(function* () {
      const dir = yield* makeTempDir()
      const store = yield* ReplayStore.make(dir, { id: "run-2", source, hosts })
      const bytes = new Uint8Array([137, 80, 78, 71, 1, 2, 3])
      const shot = yield* store.writeShot(bytes, "png")
      expect(shot).toBe(yield* store.writeShot(bytes, ".png"))
      expect(shot).toMatch(/^shots\/[0-9a-f]{64}\.png$/)

      const rendered = yield* store.renderShot(frame("ok"))
      expect(rendered).toMatch(/^shots\/[0-9a-f]{64}\.png$/)
      const path = yield* store.finalize()

      const archive = yield* readReplay(path)
      expect(archive.files.filter((entry) => entry.startsWith("shots/"))).toHaveLength(2)
      expect(archive.readShot(shot)).toEqual(bytes)
      const png = archive.readShot(rendered)!
      expect(Array.from(png.slice(0, 4))).toEqual([137, 80, 78, 71])
      expect(archive.read(shot)).toBeDefined()
      expect(archive.readText("replay.json")).toContain('"format": "replay-v1"')

      const zip = yield* Effect.promise(() => readFile(path))
      const methods = zipMethods(new Uint8Array(zip))
      expect(methods[shot]).toBe(0)
      expect(methods[rendered]).toBe(0)
      expect(methods["replay.json"]).toBe(8)
      expect(yield* Effect.promise(() => readdir(join(dir, "replay")).catch(() => []))).toEqual([])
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
      const archive = yield* readReplay(path)
      expect(archive.replay.steps).toHaveLength(labels.length)
      for (const result of results) {
        expect(archive.replay.steps[result.index]?.label).toBe(result.label)
      }
      expect(new Set(archive.replay.steps.map((item) => item.label)).size).toBe(labels.length)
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
      const archive = yield* readReplay(path)
      const contents = JSON.parse(archive.readText("replay.json")!)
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
      const archive = yield* readReplay(path)
      expect(archive.replay.hosts).toEqual([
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
