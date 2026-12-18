import { readdir, readFile, rm, stat } from "node:fs/promises"
import { basename, dirname, join, resolve } from "node:path"
import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { OpenCodeDriver, tui } from "../../src/index.js"
import type { ExportKind } from "../../src/index.js"
import { runMediaDirectory } from "../../src/instance/media.js"
import { readReplay } from "../../src/replay/node.js"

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
        return { artifacts: ctx.artifacts }
      }),
    exports === undefined ? undefined : { export: exports },
  )
  return { result }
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
      const { result } = run()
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
      expect(entries.some((entry) => entry.endsWith(".replay.zip"))).toBe(false)
    }),
  )

  it.live("exports only the replay with --export replay", () =>
    Effect.gen(function* () {
      const { result } = run(["replay"])
      const value = yield* result
      const media = yield* Effect.promise(() => mediaDirectory(value.value.artifacts))
      yield* Effect.addFinalizer(() => cleanup(value.value.artifacts, media))
      const { entries } = yield* Effect.promise(() =>
        artifactsAndMedia(value.value.artifacts),
      )
      const zip = join(media, `replay-${basename(value.value.artifacts)}.replay.zip`)
      expect(value.report.replay).toBe(zip)
      expect(value.report.recordings).toEqual([])
      expect(entries).toEqual([`replay-${basename(value.value.artifacts)}.replay.zip`])
      expect(entries).not.toContain("replay")
      const archive = yield* readReplay(value.report.replay!)
      expect(archive.replay.outcome).toEqual({ status: "pass" })
      expect(archive.replay.steps.map((step) => step.action)).toEqual([
        { host: "alice", op: "resize", args: { cols: 82, rows: 26 } },
      ])
      expect(archive.files).toContain("replay.json")
      expect(archive.files.some((entry) => entry.startsWith("frames/"))).toBe(true)
      // --export replay implies video: bundled under videos/<host>.mp4, no shots/.
      expect(archive.files.some((entry) => entry.startsWith("shots/"))).toBe(false)
      expect(archive.files).toContain("videos/alice.mp4")
      expect(archive.replay.videos).toEqual([
        expect.objectContaining({
          host: "alice",
          path: "videos/alice.mp4",
          mime: "video/mp4",
        }),
      ])
      expect(archive.readVideo("videos/alice.mp4")?.byteLength).toBeGreaterThan(0)
      expect(typeof archive.replay.boot.observe.alice?.videoAtMs).toBe("number")
      expect(
        typeof archive.replay.steps[0]?.observe.alice?.videoAtMs,
      ).toBe("number")
      expect(typeof archive.replay.videos?.[0]?.durationMs).toBe("number")
      // The temporary MP4 and timeline are removed when only replay was requested.
      expect(yield* exists(join(media, "recording-alice.mp4"))).toBe(false)
      expect(yield* exists(join(media, "recording-alice.jsonl"))).toBe(false)
      expect(yield* exists(join(media, "replay"))).toBe(false)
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
      expect(value.report.recordings).toEqual([join(media, "recording-alice.mp4")])
      expect(entries.sort()).toEqual(["recording-alice.jsonl", "recording-alice.mp4"])
      expect(entries.some((entry) => entry === "replay")).toBe(false)
      expect(yield* exists(value.report.recordings[0]!)).toBe(true)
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
      const id = basename(value.value.artifacts)
      expect(value.report.replay).toBe(join(media, `replay-${id}.replay.zip`))
      expect(value.report.recordings).toEqual([join(media, "recording-alice.mp4")])
      expect(entries.sort()).toEqual(
        [`recording-alice.jsonl`, "recording-alice.mp4", `replay-${id}.replay.zip`].sort(),
      )
      expect(yield* exists(value.report.replay!)).toBe(true)
      expect(yield* exists(value.report.recordings[0]!)).toBe(true)
      const archive = yield* readReplay(value.report.replay!)
      expect(archive.replay.outcome).toEqual({ status: "pass" })
      expect(archive.files).toContain("videos/alice.mp4")
      expect(archive.files.some((entry) => entry.startsWith("shots/"))).toBe(false)
      expect(archive.replay.videos).toEqual([
        expect.objectContaining({
          host: "alice",
          path: "videos/alice.mp4",
          mime: "video/mp4",
        }),
      ])
      expect(typeof archive.replay.boot.observe.alice?.videoAtMs).toBe("number")
      expect(
        typeof archive.replay.steps[0]?.observe.alice?.videoAtMs,
      ).toBe("number")
      expect(archive.readVideo("videos/alice.mp4")?.byteLength).toBeGreaterThan(0)
    }),
  )

  it.live("cleans TUI sidecars when --export replay alone succeeds", () =>
    Effect.gen(function* () {
      const result = yield* OpenCodeDriver.useReport(
        {
          keepArtifacts: true,
          hosts: { alice: tui({ keypressOverlay: true }) },
          opencode: { command: fakeOpenCode },
        },
        (ctx) =>
          Effect.gen(function* () {
            yield* ctx.hosts.alice.waitFor((state) =>
              Effect.succeed(state.focused.editor),
            )
            const media = runMediaDirectory(ctx.artifacts)
            yield* ctx.hosts.alice.recording.mark("marked")
            yield* ctx.hosts.alice.press("x")
            yield* Effect.promise(() =>
              Bun.write(
                join(media, "recording-alice.pointers.jsonl"),
                '{"action":"move","atMs":1,"x":0,"y":0}\n',
              ),
            )
            return ctx.artifacts
          }),
        { export: ["replay"] },
      )
      const media = yield* Effect.promise(() => mediaDirectory(result.value))
      yield* Effect.addFinalizer(() => cleanup(result.value, media))
      const { entries } = yield* Effect.promise(() =>
        artifactsAndMedia(result.value),
      )
      expect(entries).toEqual([`replay-${basename(result.value)}.replay.zip`])
    }),
  )

  it.live("cleans temporary recordings and sidecars when make exits before settle", () =>
    Effect.gen(function* () {
      let artifacts = ""
      let media = ""
      yield* Effect.scoped(
        Effect.gen(function* () {
          const driver = yield* OpenCodeDriver.make({
            keepArtifacts: true,
            hosts: { alice: tui({ keypressOverlay: true }) },
            opencode: { command: fakeOpenCode },
            export: ["replay"],
          })
          artifacts = driver.artifacts
          media = runMediaDirectory(artifacts)
          yield* driver.hosts.alice.waitFor((state) =>
            Effect.succeed(state.focused.editor),
          )
          yield* driver.hosts.alice.recording.mark("abandoned")
          yield* driver.hosts.alice.press("x")
          yield* Effect.promise(() =>
            Bun.write(join(media, "recording-alice.pointers.jsonl"), "{}\n"),
          )
        }),
      )
      yield* Effect.addFinalizer(() => cleanup(artifacts, media))
      const { entries } = yield* Effect.promise(() =>
        artifactsAndMedia(artifacts),
      )
      const id = basename(artifacts)
      expect(entries).toEqual([`replay-${id}.replay.zip`])
      const archive = yield* readReplay(join(media, `replay-${id}.replay.zip`))
      expect(archive.replay.outcome.status).toBe("fail")
    }),
  )

  it.live("cleans temporary recordings and sidecars when replay video finalization fails", () =>
    Effect.gen(function* () {
      let artifacts = ""
      const failure = yield* OpenCodeDriver.useReport(
        {
          keepArtifacts: true,
          hosts: { alice: tui({ keypressOverlay: true }) },
          opencode: { command: fakeOpenCode },
        },
        (ctx) =>
          Effect.gen(function* () {
            artifacts = ctx.artifacts
            yield* ctx.hosts.alice.waitFor((state) =>
              Effect.succeed(state.focused.editor),
            )
            const media = runMediaDirectory(ctx.artifacts)
            yield* ctx.hosts.alice.recording.mark("will fail")
            yield* ctx.hosts.alice.press("x")
            yield* Effect.promise(() =>
              rm(join(media, "recording-alice.jsonl"), { force: true }),
            )
            yield* Effect.promise(() =>
              Bun.write(join(media, "recording-alice.pointers.jsonl"), "{}\n"),
            )
            return ctx.artifacts
          }),
        { export: ["replay"] },
      ).pipe(Effect.flip)
      expect(failure).toBeDefined()
      const media = runMediaDirectory(artifacts)
      yield* Effect.addFinalizer(() => cleanup(artifacts, media))
      const { entries } = yield* Effect.promise(() =>
        artifactsAndMedia(artifacts),
      )
      const id = basename(artifacts)
      expect(entries).toEqual([`replay-${id}.replay.zip`])
      const archive = yield* readReplay(join(media, `replay-${id}.replay.zip`))
      expect(archive.replay.outcome.status).toBe("fail")
      expect(archive.replay.boot.observe.alice?.videoAtMs).toBeUndefined()
      expect(archive.replay.boot.observe.alice?.screenshot).toMatch(/^shots\//)
      expect(archive.files.some((entry) => entry.startsWith("shots/"))).toBe(true)
      expect(archive.files.some((entry) => entry.startsWith("videos/"))).toBe(false)
    }),
  )

  it.live("ignores runner options passed to use", () =>
    Effect.gen(function* () {
      let artifacts = ""
      const use = OpenCodeDriver.use as unknown as (
        options: {
          readonly keepArtifacts: boolean
          readonly hosts: { readonly alice: ReturnType<typeof tui> }
          readonly opencode: { readonly command: ReadonlyArray<string> }
        },
        program: (ctx: { readonly artifacts: string }) => Effect.Effect<void>,
        runnerOptions: { readonly export: ReadonlyArray<ExportKind> },
      ) => Effect.Effect<void>
      yield* use(
        {
          keepArtifacts: true,
          hosts: { alice: tui() },
          opencode: { command: fakeOpenCode },
        },
        (ctx) =>
          Effect.sync(() => {
            artifacts = ctx.artifacts
          }),
        { export: ["video"] },
      )
      const media = yield* Effect.promise(() => mediaDirectory(artifacts))
      yield* Effect.addFinalizer(() => cleanup(artifacts, media))
      const { entries } = yield* Effect.promise(() =>
        artifactsAndMedia(artifacts),
      )
      expect(entries.some((entry) => entry.endsWith(".mp4"))).toBe(false)
      expect(entries.some((entry) => entry.endsWith(".replay.zip"))).toBe(false)
    }),
  )
})
