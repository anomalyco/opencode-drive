import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { inflateSync, zipSync, type Zippable } from "fflate"
import {
  decodeReplaySync,
  decodeTerminalFrameSync,
  type Replay,
  type TerminalFrame,
} from "./schema.js"

/** File name for the single replay archive in the run media directory. */
export function replayIdSafe(id: string): string {
  const safe = id.replace(/[^A-Za-z0-9._-]/g, "_")
  if (safe.length === 0) throw new Error("replay id must contain a file-name character")
  return safe
}

export function replayArchiveName(id: string): string {
  return `replay-${replayIdSafe(id)}.replay.zip`
}

export class ReplayArchiveError extends Schema.TaggedError<ReplayArchiveError>()(
  "ReplayArchiveError",
  {
    operation: Schema.String,
    message: Schema.String,
  },
) {}

/** A decoded replay archive: the replay document plus lazy access to its files. */
export interface ReplayArchive {
  /** The schema-decoded replay-v1 document stored in `replay.json`. */
  readonly replay: Replay
  /** Absolute archive path when read from disk; absent for in-memory bytes. */
  readonly path?: string
  /** Sorted paths of every file in the archive (`replay.json`, `shots/…`, `frames/…`, `videos/…`). */
  readonly files: ReadonlyArray<string>
  /** Raw bytes of one archive entry by its path inside the zip. */
  read(path: string): Uint8Array | undefined
  /** UTF-8 text of one archive entry. */
  readText(path: string): string | undefined
  /** Validated JSON of one `frames/*.json` entry. */
  readFrame(path: string): TerminalFrame | undefined
  /** Raw PNG/image bytes of one `shots/*` entry. */
  readShot(path: string): Uint8Array | undefined
  /** Raw MP4 bytes of one `videos/*` entry (zero-copy for STORED videos). */
  readVideo(path: string): Uint8Array | undefined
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

export function archiveError(operation: string, cause: unknown) {
  return cause instanceof ReplayArchiveError
    ? cause
    : new ReplayArchiveError({
        operation,
        message: cause instanceof Error ? cause.message : String(cause),
      })
}

interface ZipEntry {
  readonly name: string
  readonly flags: number
  readonly method: number
  readonly compressedSize: number
  readonly uncompressedSize: number
  readonly localHeaderOffset: number
}

const EOCD_SIGNATURE = 0x06054b50
const CENTRAL_SIGNATURE = 0x02014b50
const LOCAL_SIGNATURE = 0x04034b50

function parseCentralDirectory(bytes: Uint8Array): Map<string, ZipEntry> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let eocd = -1
  const minimum = Math.max(0, bytes.length - 22 - 0xffff)
  for (let offset = bytes.length - 22; offset >= minimum; offset -= 1) {
    if (view.getUint32(offset, true) === EOCD_SIGNATURE) {
      eocd = offset
      break
    }
  }
  if (eocd === -1)
    throw new ReplayArchiveError({
      operation: "replay.unzip",
      message: "replay archive has no zip end-of-central-directory record",
    })
  const disk = view.getUint16(eocd + 4, true)
  const centralDisk = view.getUint16(eocd + 6, true)
  const diskEntries = view.getUint16(eocd + 8, true)
  const totalEntries = view.getUint16(eocd + 10, true)
  const centralSize = view.getUint32(eocd + 12, true)
  const centralOffset = view.getUint32(eocd + 16, true)
  const commentLength = view.getUint16(eocd + 20, true)
  if (eocd + 22 + commentLength > bytes.length)
    throw new ReplayArchiveError({
      operation: "replay.unzip",
      message: "replay archive has a truncated central directory",
    })
  if (disk !== 0 || centralDisk !== 0 || diskEntries !== totalEntries)
    throw new ReplayArchiveError({
      operation: "replay.unzip",
      message: "multi-disk zip archives are not supported",
    })
  if (
    totalEntries === 0xffff ||
    centralSize === 0xffffffff ||
    centralOffset === 0xffffffff
  )
    throw new ReplayArchiveError({
      operation: "replay.unzip",
      message: "zip64 replay archives are not supported",
    })
  if (centralOffset + centralSize > bytes.length)
    throw new ReplayArchiveError({
      operation: "replay.unzip",
      message: "replay archive central directory is out of bounds",
    })

  const decoder = new TextDecoder()
  const entries = new Map<string, ZipEntry>()
  let offset = centralOffset
  for (let index = 0; index < totalEntries; index += 1) {
    if (offset + 46 > bytes.length || view.getUint32(offset, true) !== CENTRAL_SIGNATURE)
      throw new ReplayArchiveError({
        operation: "replay.unzip",
        message: `invalid zip central directory entry at offset ${offset}`,
      })
    const flags = view.getUint16(offset + 8, true)
    const method = view.getUint16(offset + 10, true)
    const compressedSize = view.getUint32(offset + 20, true)
    const uncompressedSize = view.getUint32(offset + 24, true)
    const nameLength = view.getUint16(offset + 28, true)
    const extraLength = view.getUint16(offset + 30, true)
    const entryCommentLength = view.getUint16(offset + 32, true)
    const localHeaderOffset = view.getUint32(offset + 42, true)
    const end = offset + 46 + nameLength + extraLength + entryCommentLength
    if (end > bytes.length)
      throw new ReplayArchiveError({
        operation: "replay.unzip",
        message: "replay archive central directory entry is truncated",
      })
    const name = decoder.decode(bytes.subarray(offset + 46, offset + 46 + nameLength))
    entries.set(name, {
      name,
      flags,
      method,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    })
    offset = end
  }
  return entries
}

function readZipEntry(bytes: Uint8Array, entry: ZipEntry): Uint8Array {
  if ((entry.flags & 0x1) !== 0)
    throw new ReplayArchiveError({
      operation: "replay.unzip",
      message: `encrypted zip entry is not supported: ${entry.name}`,
    })
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const local = entry.localHeaderOffset
  if (local + 30 > bytes.length || view.getUint32(local, true) !== LOCAL_SIGNATURE)
    throw new ReplayArchiveError({
      operation: "replay.unzip",
      message: `invalid local file header for ${entry.name}`,
    })
  const nameLength = view.getUint16(local + 26, true)
  const extraLength = view.getUint16(local + 28, true)
  const dataStart = local + 30 + nameLength + extraLength
  const dataEnd = dataStart + entry.compressedSize
  if (dataEnd > bytes.length)
    throw new ReplayArchiveError({
      operation: "replay.unzip",
      message: `truncated zip entry: ${entry.name}`,
    })
  const compressed = bytes.subarray(dataStart, dataEnd)
  if (entry.method === 0) return compressed
  if (entry.method === 8) {
    try {
      return inflateSync(compressed)
    } catch (cause) {
      throw archiveError("replay.unzip", cause)
    }
  }
  throw new ReplayArchiveError({
    operation: "replay.unzip",
    message: `unsupported zip compression method ${entry.method} for ${entry.name}`,
  })
}

/**
 * Opens a replay archive from zip bytes, reading only `replay.json` eagerly.
 * Stored entries are returned as zero-copy views into `bytes`; DEFLATE entries
 * are inflated on demand when read.
 */
export function openReplayArchive(
  bytes: Uint8Array,
  path?: string,
): ReplayArchive {
  let entries: Map<string, ZipEntry>
  try {
    entries = parseCentralDirectory(bytes)
  } catch (cause) {
    throw archiveError("replay.unzip", cause)
  }
  const files = [...entries.keys()].sort()
  const decoded = new Map<string, Uint8Array>()
  const getEntry = (entry: string): ZipEntry | undefined => {
    if (entry.length === 0 || entry.startsWith("/") || entry.includes("\\")) return undefined
    if (entry.split("/").some((part) => part === ".." || part === ".")) return undefined
    return entries.get(entry)
  }
  const read = (entry: string): Uint8Array | undefined => {
    const zipEntry = getEntry(entry)
    if (zipEntry === undefined) return undefined
    const cached = decoded.get(entry)
    if (cached !== undefined) return cached
    const contents = readZipEntry(bytes, zipEntry)
    if (zipEntry.method !== 0) decoded.set(entry, contents)
    return contents
  }
  const replayBytes = read("replay.json")
  if (replayBytes === undefined)
    throw new ReplayArchiveError({
      operation: "replay.read",
      message: "replay archive does not contain replay.json",
    })
  let raw: unknown
  try {
    raw = JSON.parse(new TextDecoder().decode(replayBytes))
  } catch (cause) {
    throw archiveError("replay.parse", cause)
  }
  let replay: Replay
  try {
    replay = decodeReplaySync(raw)
  } catch (cause) {
    throw archiveError("replay.decode", cause)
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
      if (!entry.startsWith("frames/")) return undefined
      const contents = read(entry)
      if (contents === undefined) return undefined
      let rawFrame: unknown
      try {
        rawFrame = JSON.parse(new TextDecoder().decode(contents))
      } catch (cause) {
        throw archiveError("replay.parse", cause)
      }
      try {
        return decodeTerminalFrameSync(rawFrame)
      } catch (cause) {
        throw archiveError("replay.decode", cause)
      }
    },
    readShot: (entry) => {
      if (!entry.startsWith("shots/")) return undefined
      return read(entry)
    },
    readVideo: (entry) => {
      if (!entry.startsWith("videos/")) return undefined
      return read(entry)
    },
  }
}

/**
 * Reads a replay archive from in-memory zip bytes, validates `replay.json`,
 * and returns the decoded replay with lazy access to its frames and screenshots.
 * This browser-safe entry only accepts bytes; import `opencode-drive/replay/node`
 * to read a path from disk.
 */
export function readReplay(
  bytes: Uint8Array,
): Effect.Effect<ReplayArchive, ReplayArchiveError> {
  return Effect.try({
    try: () => {
      if (!(bytes instanceof Uint8Array))
        throw new Error(
          "readReplay from opencode-drive/replay expects Uint8Array; use opencode-drive/replay/node for paths",
        )
      return openReplayArchive(bytes, undefined)
    },
    catch: (cause) => archiveError("replay.read", cause),
  })
}

/** Synchronous companion to `readReplay` for in-memory zip bytes. */
export function readReplaySync(bytes: Uint8Array): ReplayArchive {
  if (!(bytes instanceof Uint8Array))
    throw new Error(
      "readReplaySync from opencode-drive/replay expects Uint8Array; use opencode-drive/replay/node for paths",
    )
  return openReplayArchive(bytes, undefined)
}

/** Alias for `readReplay` when the archive is referred to by its zip format. */
export const decodeReplayArchive = readReplay
