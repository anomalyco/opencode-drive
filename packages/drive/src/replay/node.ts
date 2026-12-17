import { readFileSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { resolve } from "node:path"
import * as Effect from "effect/Effect"
import {
  archiveError,
  openReplayArchive,
  ReplayArchiveError,
  type ReplayArchive,
} from "./archive.js"

export * from "./schema.js"
export { imageHash, maskScreenText, screenHash } from "./hash.js"
export {
  encodeReplayArchive,
  ReplayArchiveError,
  replayArchiveName,
} from "./archive.js"
export type { ReplayArchive } from "./archive.js"
export { ReplayStore } from "./store.js"
export type { StepPatch, Store as ReplayStoreService } from "./store.js"
export { ReplayRecorder } from "./recorder.js"
export type { FinalizeInput, ReplayRecorderOptions } from "./recorder.js"

function readBytes(bytes: Uint8Array, path?: string): ReplayArchive {
  try {
    return openReplayArchive(bytes, path)
  } catch (cause) {
    throw archiveError("replay.read", cause)
  }
}

/**
 * Reads a replay archive from a `.replay.zip` path or from in-memory zip
 * bytes, validates `replay.json`, and returns the decoded replay with lazy
 * access to its frames and screenshots by path.
 */
export function readReplay(
  source: string | Uint8Array,
): Effect.Effect<ReplayArchive, ReplayArchiveError> {
  if (source instanceof Uint8Array) {
    return Effect.try({
      try: () => readBytes(source, undefined),
      catch: (cause) => archiveError("replay.read", cause),
    })
  }
  const path = resolve(source)
  return Effect.tryPromise({
    try: async () =>
      readBytes(new Uint8Array(await readFile(path)), path),
    catch: (cause) => archiveError("replay.read", cause),
  })
}

/** Synchronous companion to `readReplay` for tools that cannot yield an Effect. */
export function readReplaySync(source: string | Uint8Array): ReplayArchive {
  if (source instanceof Uint8Array) return readBytes(source, undefined)
  const path = resolve(source)
  return readBytes(new Uint8Array(readFileSync(path)), path)
}

/** Alias for `readReplay` when the archive is referred to by its zip format. */
export const decodeReplayArchive = readReplay
