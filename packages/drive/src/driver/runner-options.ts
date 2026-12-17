/** Optional artifacts a run can export at settlement. */
export type ExportKind = "replay" | "video"

/** Runner-level options supplied by the CLI (or programmatically to make/useReport). */
export interface RunnerOptions {
  readonly export?: ReadonlyArray<ExportKind>
  /** Resolved script path, recorded in replay source.script. */
  readonly script?: string
}

let current: RunnerOptions = {}

/** Sets the runner options the CLI passes to the script's driver call. */
export function setRunnerOptions(options: RunnerOptions | undefined): void {
  current = options ?? {}
}

export function getRunnerOptions(): RunnerOptions {
  return current
}

export function normalizeExports(
  exports: ReadonlyArray<ExportKind> | undefined,
): ReadonlyArray<ExportKind> {
  if (exports === undefined) return []
  const result: Array<ExportKind> = []
  for (const kind of exports) {
    if (kind !== "replay" && kind !== "video") throw new Error(`unknown export "${String(kind)}"`)
    if (!result.includes(kind)) result.push(kind)
  }
  return result
}
