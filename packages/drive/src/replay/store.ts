import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import * as Semaphore from "effect/Semaphore"
import type { Terminal } from "../client/protocol.js"
import type { CapturedFrame as RecordedCapturedFrame } from "../recording/types.js"
import { encodeReplayArchive, replayArchiveName } from "./archive.js"
import { sha256Hex } from "./hash.js"
import {
  encodeReplay,
  type Boot,
  type Host,
  type Outcome,
  type Replay,
  type Source,
  type Step,
} from "./schema.js"

export class ReplayStoreError extends Schema.TaggedError<ReplayStoreError>()(
  "ReplayStoreError",
  {
    operation: Schema.String,
    message: Schema.String,
  },
) {}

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
  finalize(): Effect.Effect<string, ReplayStoreError>
}

export const make = Effect.fn("ReplayStore.make")(function* (
  directory: string,
  options: Options,
) {
  const root = resolve(directory)
  const staging = join(root, "replay")
  yield* attempt("replay.init", () => mkdir(staging, { recursive: true }))
  const lock = yield* Semaphore.make(1)
  const written = new Set<string>()
  const hosts: Host[] = options.hosts.map((host) => stripUndefined(host))
  const source = options.source
  const id = options.id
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

  const finalize = () =>
    lock.withPermit(
      Effect.gen(function* () {
        const replay: Replay = stripUndefined({
          format: "replay-v1",
          id,
          source,
          hosts: [...hosts],
          boot,
          steps: [...steps],
          outcome,
        })
        const encoded = yield* encodeReplay(replay).pipe(
          Effect.mapError((cause) => error("replay.finalize", cause)),
        )
        const json = `${JSON.stringify(encoded, undefined, 2)}\n`
        const files: Record<string, Uint8Array> = {
          "replay.json": new TextEncoder().encode(json),
        }
        for (const relative of written) {
          const bytes = yield* attempt("replay.finalize", () =>
            readFile(join(staging, relative)),
          )
          files[relative] = new Uint8Array(bytes)
        }
        const zip = encodeReplayArchive(files)
        const file = join(root, replayArchiveName(id))
        yield* attempt("replay.finalize", () => atomicWrite(file, zip))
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
