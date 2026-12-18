import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Ref from "effect/Ref"
import { runFfmpeg } from "./ffmpeg.js"

/** Default polling interval for gui() image recording. */
export const ImagePollingIntervalMs = 100

export interface ImageFrameCapture {
  readonly atMs: number
  readonly png: Uint8Array
}

export interface ImageFrameSegment {
  readonly startMs: number
  readonly endMs: number
  readonly png: Uint8Array
}

export interface DedupedImageFrames {
  readonly frames: ReadonlyArray<ImageFrameSegment>
  readonly durationMs: number
}

export function samePngBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false
  for (let index = 0; index < left.byteLength; index += 1)
    if (left[index] !== right[index]) return false
  return true
}

/**
 * Collapses consecutive identical captures into one displayed segment while
 * keeping the last capture timestamp so the recording duration stays exact.
 */
export function dedupeImageFrames(
  captures: ReadonlyArray<ImageFrameCapture>,
  stoppedAtMs?: number,
): DedupedImageFrames {
  const frames: Array<{ startMs: number; endMs: number; png: Uint8Array }> = []
  let lastPng: Uint8Array | undefined
  let lastAtMs = 0
  for (const capture of captures) {
    const atMs = Math.max(0, capture.atMs)
    lastAtMs = Math.max(lastAtMs, atMs)
    if (lastPng !== undefined && samePngBytes(lastPng, capture.png)) {
      const last = frames[frames.length - 1]
      if (last !== undefined) last.endMs = Math.max(last.endMs, atMs)
      continue
    }
    const previous = frames[frames.length - 1]
    if (previous !== undefined) previous.endMs = Math.max(previous.startMs, atMs)
    frames.push({
      startMs: frames.length === 0 ? 0 : atMs,
      endMs: atMs,
      png: capture.png,
    })
    lastPng = capture.png
  }
  const endMs = Math.max(lastAtMs, stoppedAtMs ?? 0)
  const last = frames[frames.length - 1]
  if (last !== undefined) last.endMs = Math.max(last.endMs, endMs)
  return {
    frames,
    durationMs: last === undefined ? 0 : Math.max(0, last.endMs),
  }
}

export interface EncodeImageSequenceOptions {
  readonly ffmpegPath?: string
  readonly signal?: AbortSignal
}

/**
 * Encodes a captured PNG sequence into an H.264 yuv420p MP4 using ffmpeg's
 * concat demuxer with exact per-frame duration lines. The final frame is
 * repeated so the demuxer honors the preceding duration line.
 */
export async function encodeImageSequence(
  frames: ReadonlyArray<ImageFrameSegment>,
  output: string,
  options: EncodeImageSequenceOptions = {},
): Promise<void> {
  if (frames.length === 0) throw new Error("image recording has no frames")
  await mkdir(dirname(output), { recursive: true })
  const directory = await mkdtemp(join(tmpdir(), "opencode-drive-images-"))
  try {
    const lines = ["ffconcat version 1.0"]
    const files: string[] = []
    for (const [index, frame] of frames.entries()) {
      options.signal?.throwIfAborted()
      const file = join(directory, `frame-${index}.png`)
      await writeFile(file, frame.png, { signal: options.signal })
      files.push(file)
      const quoted = file.replace(/'/g, "'\\''")
      const durationMs = Math.max(frame.endMs - frame.startMs, 1)
      lines.push(
        `file '${quoted}'`,
        "option framerate 1000",
        `duration ${(durationMs / 1000).toFixed(6)}`,
      )
    }
    const lastFile = files[files.length - 1]!
    lines.push(
      `file '${lastFile.replace(/'/g, "'\\''")}'`,
      "option framerate 1000",
    )
    const concat = join(directory, "frames.ffconcat")
    await writeFile(concat, `${lines.join("\n")}\n`, { signal: options.signal })
    await runFfmpeg(
      options.ffmpegPath ?? "ffmpeg",
      [
        "-y",
        "-f",
        "concat",
        "-safe",
        "0",
        "-i",
        concat,
        "-vf",
        "scale=trunc(iw/2)*2:trunc(ih/2)*2",
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        "-g",
        "15",
        "-movflags",
        "+faststart",
        output,
      ],
      options.signal,
    )
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

export interface ImageRecordingOptions {
  /** Captures one PNG frame (for example ui.captureImage()). */
  readonly capture: () => Effect.Effect<Uint8Array, unknown>
  /** Final H.264 MP4 path written by finish(). */
  readonly output: string
  readonly ffmpegPath?: string
  /** Polling interval in milliseconds. Defaults to 100. */
  readonly intervalMs?: number
  /** Monotonic clock in milliseconds; defaults to performance.now(). */
  readonly nowMs?: () => number
  readonly signal?: AbortSignal
}

export interface ImageRecording {
  readonly path: string
  readonly durationMs: () => number | undefined
  /** Stops polling (idempotent) while keeping captured frames for finish(). */
  readonly stop: () => Effect.Effect<void>
  /** Stops polling, encodes the captured frames, and returns the MP4 path. */
  readonly finish: () => Effect.Effect<string, unknown>
  /** Stops polling and releases resources without encoding. */
  readonly dispose: () => Effect.Effect<void>
}

/**
 * Starts a non-overlapping background polling fiber that records captured PNGs
 * with timestamps relative to recording start, deduplicating consecutive
 * identical frames. finish() encodes the sequence to H.264 MP4 via ffmpeg.
 */
export const startImageRecording = Effect.fn("ImageRecording.start")(
  function* (options: ImageRecordingOptions) {
    const intervalMs = options.intervalMs ?? ImagePollingIntervalMs
    const now = options.nowMs ?? (() => performance.now())
    const startMs = now()
    const captures: Array<ImageFrameCapture> = []
    const running = yield* Ref.make(true)
    let stopped = false
    let stoppedAtMs: number | undefined
    let finished = false
    let finalDurationMs: number | undefined
    let fiber: Fiber.Fiber<void> | undefined

    const captureOnce = () =>
      options.capture().pipe(
        Effect.map((png) => new Uint8Array(png)),
        Effect.catchCause(() => Effect.succeed(undefined as Uint8Array | undefined)),
      )

    const poll = Effect.gen(function* () {
      while (yield* Ref.get(running)) {
        const tickStart = now()
        const png = yield* captureOnce()
        if (!(yield* Ref.get(running))) break
        if (png !== undefined) {
          const atMs = Math.max(0, now() - startMs)
          captures.push({ atMs, png })
        }
        const remaining = intervalMs - (now() - tickStart)
        if ((yield* Ref.get(running)) && remaining > 0) yield* Effect.sleep(remaining)
      }
    })
    fiber = yield* Effect.forkChild(poll)

    const stopEffect = Effect.gen(function* () {
      if (stopped) return
      stopped = true
      yield* Ref.set(running, false)
      if (stoppedAtMs === undefined) stoppedAtMs = Math.max(0, now() - startMs)
      const active = fiber
      fiber = undefined
      if (active !== undefined) yield* Fiber.interrupt(active).pipe(Effect.ignore)
    })

    const finishEffect = Effect.gen(function* () {
      if (finished) return options.output
      yield* stopEffect
      if (captures.length === 0) {
        const png = yield* captureOnce()
        if (png !== undefined)
          captures.push({ atMs: Math.max(0, now() - startMs), png })
      }
      const endMs = stoppedAtMs ?? Math.max(0, now() - startMs)
      const collected = dedupeImageFrames(captures, endMs)
      if (collected.frames.length === 0)
        return yield* Effect.fail(new Error("image recording captured no frames"))
      yield* Effect.tryPromise({
        try: (signal) =>
          encodeImageSequence(collected.frames, options.output, {
            ...(options.ffmpegPath === undefined
              ? {}
              : { ffmpegPath: options.ffmpegPath }),
            ...(options.signal === undefined
              ? { signal }
              : { signal: options.signal }),
          }),
        catch: (cause) => cause,
      })
      finalDurationMs = collected.durationMs
      finished = true
      return options.output
    })

    const disposeEffect = Effect.gen(function* () {
      yield* stopEffect
    })

    return {
      path: options.output,
      durationMs: () => {
        if (finalDurationMs !== undefined) return finalDurationMs
        if (captures.length === 0) return undefined
        const endMs = stoppedAtMs ?? Math.max(0, now() - startMs)
        return dedupeImageFrames(captures, endMs).durationMs
      },
      stop: () => stopEffect,
      finish: () => finishEffect,
      dispose: () => disposeEffect,
    } satisfies ImageRecording
  },
)
