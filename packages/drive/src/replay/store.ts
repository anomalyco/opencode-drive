import { closeSync, openSync, readSync, writeSync } from "node:fs"
import { mkdir, rename, rm, writeFile } from "node:fs/promises"
import { basename, dirname, join, resolve } from "node:path"
import * as Effect from "effect/Effect"
import * as Semaphore from "effect/Semaphore"
import { Zip, ZipDeflate, ZipPassThrough } from "fflate"
import type { Terminal } from "../client/protocol.js"
import type { CapturedFrame as RecordedCapturedFrame } from "../recording/types.js"
import { replayArchiveName, replayIdSafe } from "./archive.js"
import { sha256Hex } from "./hash.js"
import {
  encodeReplay,
  ReplayStoreError,
  type Boot,
  type Host,
  type Json,
  type Outcome,
  type Replay,
  type Source,
  type Step,
  type Video,
} from "./schema.js"

export { ReplayStoreError }

const error = (operation: string, cause: unknown) =>
  cause instanceof ReplayStoreError
    ? cause
    : new ReplayStoreError({
        operation,
        message: cause instanceof Error ? cause.message : String(cause),
      })

const attempt = <A>(operation: string, run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => error(operation, cause),
  })

async function atomicWrite(file: string, contents: string | Uint8Array) {
  await mkdir(dirname(file), { recursive: true })
  const temporary = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`
  try {
    await writeFile(temporary, contents)
    await rename(temporary, file)
  } finally {
    await rm(temporary, { force: true })
  }
}

type ZipEntry =
  | { readonly path: string; readonly bytes: Uint8Array }
  | { readonly path: string; readonly file: string }

/**
 * Streams zip entries one at a time into an open file description using
 * fflate's synchronous Zip writer. JSON entries are DEFLATE-compressed and
 * binary entries (PNGs) are passed through uncompressed, matching
 * `encodeReplayArchive`.
 */
function writeReplayZip(file: string, entries: ReadonlyArray<ZipEntry>): Promise<void> {
  const handle = openSync(file, "w")
  let failure: unknown
  try {
    const zip = new Zip((cause, chunk) => {
      if (cause) {
        failure ??= cause
        return
      }
      if (failure !== undefined || chunk.length === 0) return
      try {
        writeSync(handle, chunk)
      } catch (error) {
        failure = error
      }
    })
    return (async () => {
      const chunkSize = 64 * 1024
      const push = (
        stream: ZipDeflate | ZipPassThrough,
        chunk: Uint8Array,
        final: boolean,
      ) => {
        stream.push(chunk, final)
        if (failure !== undefined) throw failure
      }
      for (const entry of entries) {
        if (failure !== undefined) throw failure
        const stream = entry.path.endsWith(".json")
          ? new ZipDeflate(entry.path, { level: 6 })
          : new ZipPassThrough(entry.path)
        zip.add(stream)
        if ("bytes" in entry) {
          const bytes = entry.bytes
          if (bytes.length === 0) {
            push(stream, bytes, true)
          } else {
            for (let offset = 0; offset < bytes.length; offset += chunkSize) {
              const end = Math.min(offset + chunkSize, bytes.length)
              push(stream, bytes.subarray(offset, end), end === bytes.length)
            }
          }
          continue
        }
        const input = openSync(entry.file, "r")
        try {
          const buffer = new Uint8Array(chunkSize)
          let pending: Uint8Array | undefined
          for (;;) {
            const read = readSync(input, buffer, 0, chunkSize, null)
            if (read <= 0) break
            if (pending !== undefined) push(stream, pending, false)
            pending = buffer.slice(0, read)
          }
          if (pending === undefined) push(stream, new Uint8Array(0), true)
          else push(stream, pending, true)
        } finally {
          closeSync(input)
        }
      }
      zip.end()
      if (failure !== undefined) throw failure
    })().finally(() => closeSync(handle))
  } catch (cause) {
    closeSync(handle)
    return Promise.reject(cause)
  }
}

export interface Options {
  readonly id: string
  readonly source: Source
  readonly hosts: ReadonlyArray<Host>
}

export type StepPatch = Partial<Step>

/**
 * Replay schemas use `Schema.optionalKey`, which rejects an explicit
 * `undefined`. Drop undefined object properties (and array holes) recursively
 * so producers can pass optional fields directly.
 */
function stripUndefined<T>(value: T): T
function stripUndefined(value: unknown): unknown {
  if (Array.isArray(value))
    return value
      .filter((item) => item !== undefined)
      .map((item) => stripUndefined(item))
  if (value !== null && typeof value === "object") {
    const result: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value)) {
      if (item !== undefined) result[key] = stripUndefined(item)
    }
    return result
  }
  return value
}

/** A finished MP4 to bundle into the replay archive at finalize. */
export interface VideoAttachment {
  /** Absolute path of the finished MP4 on disk. */
  readonly file: string
  readonly host?: string
  /** Explicit archive path; defaults to `videos/<host>.mp4`. */
  readonly path?: string
  readonly mime?: string
  readonly tStartNs?: string
  readonly durationMs?: number
  readonly meta?: Json
}

export interface FinalizeOptions {
  readonly videos?: ReadonlyArray<VideoAttachment>
  /** Staged archive paths to omit from the zip (for example shots superseded by video). */
  readonly omit?: ReadonlyArray<string>
}

function videoArchivePath(video: VideoAttachment, used: Set<string>): string {
  let archivePath: string
  if (video.path !== undefined) {
    if (
      !video.path.startsWith("videos/") ||
      video.path.length <= "videos/".length ||
      video.path.includes("\\") ||
      video.path.split("/").some((part) => part === "" || part === ".." || part === ".")
    )
      throw new Error(`invalid video archive path: ${video.path}`)
    archivePath = video.path
  } else {
    const raw = video.host ?? basename(video.file).replace(/\.[^.]+$/, "")
    const safe = raw.replace(/[^A-Za-z0-9._-]/g, "_") || "video"
    let name = safe
    for (let index = 2; used.has(`videos/${name}.mp4`); index += 1)
      name = `${safe}-${index}`
    archivePath = `videos/${name}.mp4`
  }
  if (used.has(archivePath))
    throw new Error(`duplicate video archive path: ${archivePath}`)
  used.add(archivePath)
  return archivePath
}

export interface Store {
  /** The run media directory containing the replay archive. */
  readonly directory: string
  /** Writes a terminal frame JSON to `frames/<sha>.json` and returns the relative path. */
  writeFrame(frame: Terminal.CapturedFrame): Effect.Effect<string, ReplayStoreError>
  /** Writes image bytes to `shots/<sha>.<ext>` and returns the relative path. */
  writeShot(bytes: Uint8Array, ext: string): Effect.Effect<string, ReplayStoreError>
  /** Renders a terminal frame to a PNG screenshot in `shots/` and returns its relative path. */
  renderShot(
    frame: Terminal.CapturedFrame | RecordedCapturedFrame,
  ): Effect.Effect<string, ReplayStoreError>
  setBoot(boot: Boot): Effect.Effect<void>
  appendStep(step: Step): Effect.Effect<number>
  updateStep(index: number, patch: StepPatch): Effect.Effect<Step, ReplayStoreError>
  setOutcome(outcome: Outcome): Effect.Effect<void>
  /** Registers a host, replacing an existing host with the same id. */
  upsertHost(host: Host): Effect.Effect<void>
  /**
   * Atomically writes the `replay-<id>.replay.zip` archive into the run media
   * directory, removes the loose staging folder, and returns the archive path.
   */
  finalize(options?: FinalizeOptions): Effect.Effect<string, ReplayStoreError>
}

export const make = Effect.fn("ReplayStore.make")(function* (
  directory: string,
  options: Options,
) {
  const root = resolve(directory)
  const id = options.id
  const archiveName = replayArchiveName(id)
  const staging = join(
    root,
    `.replay-${replayIdSafe(id)}-${process.pid}-${crypto.randomUUID()}.staging`,
  )
  yield* attempt("replay.init", () => mkdir(staging, { recursive: true }))
  const lock = yield* Semaphore.make(1)
  const written = new Set<string>()
  const hosts: Host[] = options.hosts.map((host) => stripUndefined(host))
  const source = options.source
  let boot: Boot = { observe: {} }
  const steps: Step[] = []
  let outcome: Outcome = { status: "pass" }

  const writeOnce = (relative: string, contents: string | Uint8Array) =>
    Effect.gen(function* () {
      if (written.has(relative)) return
      const file = join(staging, relative)
      yield* attempt("replay.write", async () => {
        await mkdir(dirname(file), { recursive: true })
        if (await Bun.file(file).exists()) return
        await atomicWrite(file, contents)
      })
      written.add(relative)
    })

  const writeFrameUnlocked = (frame: Terminal.CapturedFrame) =>
    Effect.gen(function* () {
      const payload = {
        format: "opencode-terminal-frame-v1",
        cols: frame.cols,
        rows: frame.rows,
        cursor: frame.cursor,
        lines: frame.lines,
        ...(frame.images === undefined ? {} : { images: frame.images }),
      }
      const json = JSON.stringify(payload)
      const sha = sha256Hex(json)
      const relative = `frames/${sha}.json`
      yield* writeOnce(relative, json)
      return relative
    })

  const normalizeExtension = (ext: string) => {
    const cleaned = (ext.startsWith(".") ? ext.slice(1) : ext).toLowerCase()
    if (!/^[a-z0-9]+$/.test(cleaned))
      throw new Error(`invalid screenshot extension: ${ext}`)
    return cleaned
  }

  const writeShotUnlocked = (bytes: Uint8Array, ext: string) =>
    Effect.gen(function* () {
      let extension: string
      try {
        extension = normalizeExtension(ext)
      } catch (cause) {
        return yield* Effect.fail(error("replay.writeShot", cause))
      }
      const sha = sha256Hex(bytes)
      const relative = `shots/${sha}.${extension}`
      yield* writeOnce(relative, bytes)
      return relative
    })

  const writeFrame = (frame: Terminal.CapturedFrame) =>
    lock.withPermit(writeFrameUnlocked(frame))

  const writeShot = (bytes: Uint8Array, ext: string) =>
    lock.withPermit(writeShotUnlocked(bytes, ext))

  const renderShot = (
    frame: Terminal.CapturedFrame | RecordedCapturedFrame,
  ) =>
    lock.withPermit(
      Effect.gen(function* () {
        const png = yield* Effect.tryPromise({
          try: async () => {
            const { renderFrame } = await import("../recording/render.js")
            return renderFrame(frame)
          },
          catch: (cause) => error("replay.render", cause),
        })
        return yield* writeShotUnlocked(png, "png")
      }),
    )

  const setBoot = (next: Boot) =>
    lock.withPermit(
      Effect.sync(() => {
        boot = stripUndefined(next)
      }),
    )

  const appendStep = (step: Step) =>
    lock.withPermit(
      Effect.sync(() => {
        steps.push(stripUndefined(step))
        return steps.length - 1
      }),
    )

  const updateStep = (index: number, patch: StepPatch) =>
    lock.withPermit(
      Effect.gen(function* () {
        const current = steps[index]
        if (current === undefined)
          return yield* Effect.fail(
            error("replay.updateStep", `step ${index} does not exist`),
          )
        const changes = Object.fromEntries(
          Object.entries(patch).filter(([, value]) => value !== undefined),
        )
        const next = stripUndefined(Object.assign({}, current, changes)) as Step
        steps[index] = next
        return next
      }),
    )

  const setOutcome = (next: Outcome) =>
    lock.withPermit(
      Effect.sync(() => {
        outcome = stripUndefined(next)
      }),
    )

  const upsertHost = (host: Host) =>
    lock.withPermit(
      Effect.sync(() => {
        const next = stripUndefined(host)
        const index = hosts.findIndex((existing) => existing.id === next.id)
        if (index === -1) hosts.push(next)
        else hosts[index] = next
      }),
    )

  const finalize = (finalizeOptions: FinalizeOptions = {}) =>
    lock.withPermit(
      Effect.gen(function* () {
        const usedVideoNames = new Set<string>()
        const videos: Array<{ readonly entry: ZipEntry; readonly meta: Video }> = []
        for (const video of finalizeOptions.videos ?? []) {
          let archivePath: string
          try {
            archivePath = videoArchivePath(video, usedVideoNames)
          } catch (cause) {
            return yield* Effect.fail(error("replay.finalize", cause))
          }
          videos.push({
            entry: { path: archivePath, file: video.file },
            meta: stripUndefined({
              ...(video.host === undefined ? {} : { host: video.host }),
              path: archivePath,
              ...(video.mime === undefined ? {} : { mime: video.mime }),
              ...(video.tStartNs === undefined ? {} : { tStartNs: video.tStartNs }),
              ...(video.durationMs === undefined ? {} : { durationMs: video.durationMs }),
              ...(video.meta === undefined ? {} : { meta: video.meta }),
            }),
          })
        }
        const replay: Replay = stripUndefined({
          format: "replay-v1",
          id,
          source,
          hosts: [...hosts],
          boot,
          steps: [...steps],
          ...(videos.length === 0 ? {} : { videos: videos.map((video) => video.meta) }),
          outcome,
        })
        const encoded = yield* encodeReplay(replay).pipe(
          Effect.mapError((cause) => error("replay.finalize", cause)),
        )
        const json = `${JSON.stringify(encoded, undefined, 2)}\n`
        const omitted = new Set(finalizeOptions.omit ?? [])
        const entries: ZipEntry[] = [
          { path: "replay.json", bytes: new TextEncoder().encode(json) },
          ...[...written].sort().map((relative) => ({
            path: relative,
            file: join(staging, relative),
          })),
          ...videos.map((video) => video.entry),
        ]
          .filter((entry) => !omitted.has(entry.path))
          .sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))
        const file = join(root, archiveName)
        yield* attempt("replay.finalize", async () => {
          const temporary = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`
          try {
            await writeReplayZip(temporary, entries)
            await rename(temporary, file)
          } finally {
            await rm(temporary, { force: true })
          }
        })
        yield* attempt("replay.cleanup", () =>
          rm(staging, { recursive: true, force: true }),
        )
        return file
      }),
    )

  return {
    directory: root,
    writeFrame,
    writeShot,
    renderShot,
    setBoot,
    appendStep,
    updateStep,
    setOutcome,
    upsertHost,
    finalize,
  } satisfies Store
})

export * as ReplayStore from "./store.js"
