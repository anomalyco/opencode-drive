import { readdir, readFile, rm } from "node:fs/promises"
import { basename, dirname, join, resolve } from "node:path"
import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { OpenCodeDriver, tui } from "../../src/index.js"

const fakeOpenCode = [
  process.execPath,
  resolve("test", "fixtures", "fake-opencode.ts"),
  "no-llm-request",
]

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

describe("library export output", () => {
  it.live("does not print export lines from useReport or make", () =>
    Effect.gen(function* () {
      const printed: Array<string> = []
      const original = console.log
      console.log = (...args: Array<unknown>) => {
        printed.push(args.map(String).join(" "))
      }
      const result = yield* OpenCodeDriver.useReport(
        {
          keepArtifacts: true,
          hosts: { alice: tui() },
          opencode: { command: fakeOpenCode },
        },
        (ctx) =>
          ctx.hosts.alice
            .resize({ cols: 82, rows: 26 })
            .pipe(Effect.as({ artifacts: ctx.artifacts })),
        { export: ["replay", "video"] },
      ).pipe(
        Effect.ensuring(Effect.sync(() => {
          console.log = original
        })),
      )
      const media = yield* Effect.promise(() =>
        mediaDirectory(result.value.artifacts),
      )
      yield* Effect.promise(() =>
        Promise.all([
          rm(result.value.artifacts, { recursive: true, force: true }),
          rm(dirname(media), { recursive: true, force: true }),
        ]),
      ).pipe(Effect.ignore)
      const id = basename(result.value.artifacts)
      expect(result.report.replay).toBe(join(media, `replay-${id}.replay.zip`))
      expect(result.report.recordings).toEqual([join(media, "recording-alice.mp4")])
      expect(printed).toEqual([])
    }),
  )

  it.live("does not print export lines from make().settle()", () =>
    Effect.gen(function* () {
      const printed: Array<string> = []
      const original = console.log
      console.log = (...args: Array<unknown>) => {
        printed.push(args.map(String).join(" "))
      }
      let artifacts = ""
      const settled = yield* Effect.scoped(
        Effect.gen(function* () {
          const driver = yield* OpenCodeDriver.make({
            keepArtifacts: true,
            hosts: { alice: tui() },
            opencode: { command: fakeOpenCode },
            export: ["replay", "video"],
          })
          artifacts = driver.artifacts
          yield* driver.hosts.alice.resize({ cols: 82, rows: 26 })
          return yield* driver.settle()
        }),
      ).pipe(
        Effect.ensuring(Effect.sync(() => {
          console.log = original
        })),
      )
      const media = yield* Effect.promise(() => mediaDirectory(artifacts))
      yield* Effect.promise(() =>
        Promise.all([
          rm(artifacts, { recursive: true, force: true }),
          rm(dirname(media), { recursive: true, force: true }),
        ]),
      ).pipe(Effect.ignore)
      const id = basename(artifacts)
      expect(settled.replay).toBe(join(media, `replay-${id}.replay.zip`))
      expect(settled.recordings).toEqual([join(media, "recording-alice.mp4")])
      expect(printed).toEqual([])
    }),
  )
})
