import type { ExportRecordingOptions } from "./export.js"

export interface RecordingPaths {
  readonly timeline: string
  readonly video: string
}

export interface FinalizedRecording {
  readonly path: string
  readonly durationMs: number
  readonly trimmedStartMs: number
}

export async function finalizeRecording(
  timeline: string,
  expected: RecordingPaths,
  options?: ExportRecordingOptions,
): Promise<FinalizedRecording> {
  if (timeline !== expected.timeline)
    throw new Error(`OpenCode returned an unexpected recording path: ${timeline}`)
  if (!(await Bun.file(timeline).exists()))
    throw new Error(`OpenCode recording timeline was not created: ${timeline}`)
  const { exportRecording } = await import("./export.js")
  const { loadAnnotations } = await import("./marks.js")
  const { loadKeypresses } = await import("./keypresses.js")
  // Marks recorded during the run become footer annotations automatically.
  const annotations = options?.annotations ?? (await loadAnnotations(timeline))
  const keypresses = options?.keypresses ?? (await loadKeypresses(timeline))
  const result = await exportRecording(timeline, expected.video, { ...options, annotations, keypresses })
  return {
    path: expected.video,
    durationMs: result.durationMs,
    trimmedStartMs: result.trimmedStartMs,
  }
}
