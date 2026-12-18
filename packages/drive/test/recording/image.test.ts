import { mkdtemp, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import {
  dedupeImageFrames,
  ImagePollingIntervalMs,
  startImageRecording,
} from "../../src/recording/image.js"

// Valid 2x2 PNGs (even dimensions so scale=trunc(iw/2)*2 works).
const PNG_A = new Uint8Array(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAACXBIWXMAAAABAAAAAQBPJcTWAAAAEUlEQVR4nGNkqGcAAhYGMAAABiwAhQHKmNgAAAAASUVORK5CYII=",
    "base64",
  ),
)
const PNG_B = new Uint8Array(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAACXBIWXMAAAABAAAAAQBPJcTWAAAAEElEQVR4nGP8wwACLGCSAQANBAECv1AVswAAAABJRU5ErkJggg==",
    "base64",
  ),
)

const temporary = Effect.acquireRelease(
  Effect.promise(() => mkdtemp(join(tmpdir(), "drive-image-recording-"))),
  (dir) => Effect.promise(() => rm(dir, { recursive: true, force: true })),
)

describe("image recording", () => {
  it("uses 100ms polling by default", () => {
    expect(ImagePollingIntervalMs).toBe(100)
  })

  it("deduplicates consecutive identical PNGs and preserves the final timestamp", () => {
    const deduped = dedupeImageFrames([
      { atMs: 0, png: PNG_A },
      { atMs: 100, png: PNG_A },
      { atMs: 200, png: PNG_B },
      { atMs: 300, png: PNG_B },
    ])
    expect(deduped.frames).toHaveLength(2)
    expect(deduped.frames[0]!.startMs).toBe(0)
    expect(deduped.frames[0]!.endMs).toBe(200)
    expect(deduped.frames[1]!.startMs).toBe(200)
    expect(deduped.frames[1]!.endMs).toBe(300)
    expect(deduped.durationMs).toBe(300)

    const stoppedLater = dedupeImageFrames(
      [
        { atMs: 100, png: PNG_A },
        { atMs: 150, png: PNG_A },
      ],
      420,
    )
    expect(stoppedLater.frames).toHaveLength(1)
    expect(stoppedLater.frames[0]!.startMs).toBe(0)
    expect(stoppedLater.frames[0]!.endMs).toBe(420)
    expect(stoppedLater.durationMs).toBe(420)
  })

  it.live("polls non-overlapping captures and encodes an H.264 yuv420p MP4", () =>
    Effect.gen(function* () {
      const dir = yield* temporary
      const output = join(dir, "recording-desktop.mp4")
      let captures = 0
      let inFlight = 0
      let maxInFlight = 0
      const recording = yield* startImageRecording({
        capture: () =>
          Effect.suspend(() => {
            inFlight += 1
            maxInFlight = Math.max(maxInFlight, inFlight)
            const png = captures % 2 === 0 ? PNG_A : PNG_B
            captures += 1
            return Effect.sleep(8).pipe(
              Effect.map(() => png),
              Effect.ensuring(
                Effect.sync(() => {
                  inFlight -= 1
                }),
              ),
            )
          }),
        output,
        intervalMs: 20,
      })
      yield* Effect.sleep(95)
      const path = yield* recording.finish()
      expect(path).toBe(output)
      expect(maxInFlight).toBe(1)
      expect(captures).toBeGreaterThanOrEqual(3)
      expect(recording.durationMs()).toBeGreaterThan(0)
      expect((yield* Effect.promise(() => stat(output))).size).toBeGreaterThan(0)
      const probed = Bun.spawnSync(
        [
          "ffprobe",
          "-v",
          "error",
          "-select_streams",
          "v:0",
          "-show_entries",
          "stream=codec_name,pix_fmt",
          "-show_entries",
          "format=duration",
          "-of",
          "json",
          output,
        ],
        { stdout: "pipe", stderr: "pipe" },
      )
      expect(probed.exitCode, probed.stderr.toString()).toBe(0)
      const info = JSON.parse(probed.stdout.toString()) as {
        readonly streams: ReadonlyArray<{
          readonly codec_name: string
          readonly pix_fmt: string
        }>
        readonly format: { readonly duration: string }
      }
      expect(info.streams[0]).toMatchObject({
        codec_name: "h264",
        pix_fmt: "yuv420p",
      })
      expect(Number(info.format.duration)).toBeGreaterThan(0.03)
    }),
  )
})
