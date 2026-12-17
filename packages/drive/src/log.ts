import { appendFileSync, mkdirSync } from "node:fs"
import { dirname } from "node:path"

const prefix = "opencode-drive"
let currentLogFile = process.env.OPENCODE_DRIVE_LOG

export function logSuccess(message: string, options: { readonly terminal?: boolean } = {}) {
  const line = `${prefix}: ${message}`
  if (options.terminal !== false) console.error(process.stderr.isTTY ? `\x1b[32m${line}\x1b[0m` : line)
  append("INFO", message)
}

export function logError(message: string) {
  const line = `error: ${message}`
  console.error(process.stderr.isTTY ? `\x1b[31m${line}\x1b[0m` : line)
  append("ERROR", message)
}

/**
 * Prints one machine-readable export line to stdout:
 * `replay: <absolute path>` or `recording: <absolute path>`.
 */
export function logExport(kind: "replay" | "recording", path: string) {
  const line = `${kind}: ${path}`
  console.log(line)
  append("INFO", line)
}

function append(level: "INFO" | "ERROR", message: string) {
  if (!currentLogFile) return
  appendBestEffort(
    currentLogFile,
    `[${new Date().toISOString()}] ${level} ${message}\n`,
  )
}

function appendBestEffort(path: string, contents: string) {
  try {
    mkdirSync(dirname(path), { recursive: true })
    appendFileSync(path, contents)
  } catch {
    // Logging must not change CLI behavior.
  }
}
