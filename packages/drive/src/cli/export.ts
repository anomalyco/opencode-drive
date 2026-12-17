import type { ExportKind } from "../driver/runner-options.js"

/**
 * Parses the --export flag list: replay, video, replay,video (in any order),
 * or none for nothing.
 */
export function parseExportList(value: string): ReadonlyArray<ExportKind> {
  const trimmed = value.trim()
  if (trimmed === "none") return []
  if (trimmed === "")
    throw new Error(
      `invalid --export value ${JSON.stringify(value)}: expected none, replay, video, or replay,video`,
    )
  const result: Array<ExportKind> = []
  for (const part of trimmed.split(",")) {
    const token = part.trim()
    if (token !== "replay" && token !== "video")
      throw new Error(
        `invalid --export value ${JSON.stringify(value)}: unknown export ${JSON.stringify(token)} (expected none, replay, video, or replay,video)`,
      )
    if (!result.includes(token)) result.push(token)
  }
  return result
}
