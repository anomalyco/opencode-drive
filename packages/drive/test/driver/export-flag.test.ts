import { readdir, readFile, rm, stat } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { OpenCodeDriver, tui } from "../../src/index.js"
import type { ExportKind } from "../../src/index.js"
import { decodeReplay } from "../../src/replay/index.js"

const fakeOpenCode = [
  process.execPath,
  resolve("test", "fixtures", "fake-opencode.ts"),
  "no-llm-request",
]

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

function run(exports?: ReadonlyArray<ExportKind>) {
  let recordingPath: string | undefined
  const result = OpenCodeDriver.useReport(
    {
      keepArtifacts: true,
      hosts: { alice: tui() },
      opencode: { command: fakeOpenCode },
    },
    (ctx) =>
      Effect.gen(function* () {
        yield* ctx.hosts.alice.waitFor((state) => Effect.succeed(state.focused.editor))
        yield* ctx.hosts.alice.resize({ cols: 82, rows: 26 })
        recordingPath = ctx.hosts.alice.recording.path
        return { artifacts: ctx.artifacts, recording: ctx.hosts.alice.recording }
      }),
    exports === undefined ? undefined : { export: exports },
  )
  return { result, recordingPath: () => recordingPath }
}

async function artifactsAndMedia(artifacts: string) {
  const media = await mediaDirectory(artifacts)
  return { media, entries: await readdir(media).catch(() => [] as Array<string>) }
}

const cleanup = (artifacts: string, media: string) =>
  Effect.promise(async () => {
    await rm(dirname(media), { recursive: true, force: true })
    await rm(artifacts, { recursive: true, force: true })
  }).pipe(Effect.ignore)

describe("run exports", () => {
  it.live("defaults to exporting nothing", () =>
    Effect.gen(function* () {
      const { result, recordingPath } = run()
      const value = yield* result
      const media = yield* Effect.promise(() => mediaDirectory(value.value.artifacts))
      yield* Effect.addFinalizer(() => cleanup(value.value.artifacts, media))
      const { entries } = yield* Effect.promise(() =>
        artifactsAndMedia(value.value.artifacts),
      )
      expect(value.report.replay).toBeUndefined()
      expect(value.report.recordings).toEqual([])
      expect(entries.some((entry) => entry === "replay")).toBe(false)
      expect(entries.some((entry) => entry.endsWith(".mp4"))).toBe(false)
      expect(recordingPath()).toBeUndefined()
      expect(yield* exists(join(media, "replay"))).toBe(false)
    }),
  )

  it.live("exports only the replay with --export replay", () =>
    Effect.gen(function* () {
      const { result, recordingPath } = run(["replay"])
      const value = yield* result
      const media = yield* Effect.promise(() => mediaDirectory(value.value.artifacts))
      yield* Effect.addFinalizer(() => cleanup(value.value.artifacts, media))
      const { entries } = yield* Effect.promise(() =>
        artifactsAndMedia(value.value.artifacts),
      )
      expect(value.report.replay).toBe(join(media, "replay", "replay.json"))
      expect(value.report.recordings).toEqual([])
      expect(entries).toContain("replay")
      expect(entries.some((entry) => entry.endsWith(".mp4"))).toBe(false)
      expect(recordingPath()).toBeUndefined()
      const replay = yield* decodeReplay(
        JSON.parse(yield* Effect.promise(() => readFile(value.report.replay!, "utf8"))),
      )
      expect(replay.outcome).toEqual({ status: "pass" })
      expect(replay.steps.map((step) => step.action)).toEqual([
        { host: "alice", op: "resize", args: { cols: 82, rows: 26 } },
      ])
    }),
  )

  it.live("exports only videos with --export video", () =>
    Effect.gen(function* () {
      const { result } = run(["video"])
      const value = yield* result
      const media = yield* Effect.promise(() => mediaDirectory(value.value.artifacts))
      yield* Effect.addFinalizer(() => cleanup(value.value.artifacts, media))
      const { entries } = yield* Effect.promise(() =>
        artifactsAndMedia(value.value.artifacts),
      )
      expect(value.report.replay).toBeUndefined()
      expect(value.report.recordings).toHaveLength(1)
      expect(value.report.recordings[0]).toMatch(/recording-.*\.mp4$/)
      expect(entries.some((entry) => entry === "replay")).toBe(false)
      expect(entries.filter((entry) => entry.endsWith(".mp4"))).toHaveLength(1)
      expect(yield* exists(value.report.recordings[0]!)).toBe(true)
      expect(value.value.recording.path).toBe(value.report.recordings[0])
      expect(value.value.recording.timeline).toBeDefined()
    }),
  )

  it.live("exports both replay and video with --export replay,video", () =>
    Effect.gen(function* () {
      const { result } = run(["replay", "video"])
      const value = yield* result
      const media = yield* Effect.promise(() => mediaDirectory(value.value.artifacts))
      yield* Effect.addFinalizer(() => cleanup(value.value.artifacts, media))
      const { entries } = yield* Effect.promise(() =>
        artifactsAndMedia(value.value.artifacts),
      )
      expect(value.report.replay).toBe(join(media, "replay", "replay.json"))
      expect(value.report.recordings).toHaveLength(1)
      expect(entries).toContain("replay")
      expect(entries.filter((entry) => entry.endsWith(".mp4"))).toHaveLength(1)
      expect(yield* exists(value.report.replay!)).toBe(true)
      expect(yield* exists(value.report.recordings[0]!)).toBe(true)
      const replay = yield* decodeReplay(
        JSON.parse(yield* Effect.promise(() => readFile(value.report.replay!, "utf8"))),
      )
      expect(replay.outcome).toEqual({ status: "pass" })
    }),
  )
})
