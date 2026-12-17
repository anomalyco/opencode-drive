import { readFileSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { resolve } from "node:path"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { unzipSync, zipSync, type Zippable } from "fflate"
import { decodeReplaySync, type Replay } from "./schema.js"

/** File name for the single replay archive in the run media directory. */
export function replayArchiveName(id: string): string {
  const safe = id.replace(/[^A-Za-z0-9._-]/g, "_")
  if (safe.length === 0) throw new Error("replay id must contain a file-name character")
  return `replay-${safe}.replay.zip`
}

export class ReplayArchiveError extends Schema.TaggedError<ReplayArchiveError>()(
  "ReplayArchiveError",
  {
    operation: Schema.String,
    message: Schema.String,
  },
) {}

/** A decoded replay archive: the replay document plus raw access to its files. */
export interface ReplayArchive {
  /** The schema-decoded replay-v1 document stored in `replay.json`. */
  readonly replay: Replay
  /** Absolute archive path when read from disk; absent for in-memory bytes. */
  readonly path?: string
  /** Sorted paths of every file in the archive (`replay.json`, `shots/…`, `frames/…`). */
  readonly files: ReadonlyArray<string>
  /** Raw bytes of one archive entry by its path inside the zip. */
  read(path: string): Uint8Array | undefined
  /** UTF-8 text of one archive entry. */
  readText(path: string): string | undefined
  /** Parsed JSON of one `frames/*.json` entry. */
  readFrame(path: string): unknown
  /** Raw PNG/image bytes of one `shots/*` entry. */
  readShot(path: string): Uint8Array | undefined
}

/**
 * Packs replay files into one zip. JSON documents (`replay.json`,
 * `frames/*.json`) are DEFLATE-compressed; PNGs and other binary entries are
 * stored uncompressed. Paths stay exactly as they are inside the archive.
 */
export function encodeReplayArchive(files: Record<string, Uint8Array>): Uint8Array {
  const entries: Zippable = {}
  for (const path of Object.keys(files).sort()) {
    const bytes = files[path]!
    entries[path] = [
      bytes,
      { level: path.endsWith(".json") ? 6 : 0 },
    ]
  }
  return zipSync(entries, { level: 6 })
}

function error(operation: string, cause: unknown) {
  return cause instanceof ReplayArchiveError
    ? cause
    : new ReplayArchiveError({
        operation,
        message: cause instanceof Error ? cause.message : String(cause),
      })
}

function makeArchive(
  bytes: Uint8Array,
  path: string | undefined,
): ReplayArchive {
  let unzipped: Record<string, Uint8Array>
  try {
    unzipped = unzipSync(bytes)
  } catch (cause) {
    throw error("replay.unzip", cause)
  }
  const files = Object.keys(unzipped).sort()
  const replayBytes = unzipped["replay.json"]
  if (replayBytes === undefined)
    throw new ReplayArchiveError({
      operation: "replay.read",
      message: "replay archive does not contain replay.json",
    })
  let raw: unknown
  try {
    raw = JSON.parse(new TextDecoder().decode(replayBytes))
  } catch (cause) {
    throw error("replay.parse", cause)
  }
  let replay: Replay
  try {
    replay = decodeReplaySync(raw)
  } catch (cause) {
    throw error("replay.decode", cause)
  }
  const read = (entry: string): Uint8Array | undefined => {
    if (entry.length === 0 || entry.startsWith("/") || entry.includes("\\")) return undefined
    if (entry.split("/").some((part) => part === ".." || part === ".")) return undefined
    return unzipped[entry]
  }
  return {
    replay,
    ...(path === undefined ? {} : { path }),
    files,
    read,
    readText: (entry) => {
      const contents = read(entry)
      return contents === undefined ? undefined : new TextDecoder().decode(contents)
    },
    readFrame: (entry) => {
      const contents = read(entry)
      if (contents === undefined) return undefined
      try {
        return JSON.parse(new TextDecoder().decode(contents)) as unknown
      } catch (cause) {
        throw error("replay.parse", cause)
      }
    },
    readShot: (entry) => {
      if (!entry.startsWith("shots/")) return undefined
      return read(entry)
    },
  }
}

/**
 * Reads a replay archive from a `.replay.zip` path or from in-memory zip
 * bytes, validates `replay.json`, and returns the decoded replay with access
 * to its frames and screenshots by path.
 */
export function readReplay(
  source: string | Uint8Array,
): Effect.Effect<ReplayArchive, ReplayArchiveError> {
  if (source instanceof Uint8Array) {
    return Effect.try({
      try: () => makeArchive(source, undefined),
      catch: (cause) => error("replay.read", cause),
    })
  }
  const path = resolve(source)
  return Effect.tryPromise({
    try: async () => makeArchive(new Uint8Array(await readFile(path)), path),
    catch: (cause) => error("replay.read", cause),
  })
}

/** Synchronous companion to `readReplay` for tools that cannot yield an Effect. */
export function readReplaySync(source: string | Uint8Array): ReplayArchive {
  if (source instanceof Uint8Array) return makeArchive(source, undefined)
  const path = resolve(source)
  return makeArchive(new Uint8Array(readFileSync(path)), path)
}

/** Alias for `readReplay` when the archive is referred to by its zip format. */
export const decodeReplayArchive = readReplay
