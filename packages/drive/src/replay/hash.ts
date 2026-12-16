import { createHash } from "node:crypto"
import type { Terminal } from "../client/protocol.js"

type Frame = Terminal.CapturedFrame
type Spans = Frame["lines"][number]["spans"]
type Span = Spans[number]
type Color = Span["fg"]

const SPINNER_GLYPHS =
  /[\u2800-\u28FF\u2580\u2582\u2584\u2586\u2588\u258C\u2590\u2591\u2592\u2593\u2596\u2597\u2598\u2599\u259A\u259B\u259C\u259D\u259E\u259F\u25A0\u25A1\u25A7\u25A8\u25A9\u25AA\u25AB\u{1CD00}-\u{1CEAF}\u{1FB00}-\u{1FBFF}]/gu

const ISO_TIMESTAMP = /\d{4}-\d{2}-\d{2}T[\d:.]+Z?/g
const COMPOUND_DURATION = /\b\d+m \d+s\b/g
const DURATION = /\b\d+(\.\d+)?(?:ms|s|m)\b/g
const CLOCK_TIME = /\b\d{1,2}:\d{2}(:\d{2})?(\s*[AP]M)?\b/g
const PREFIXED_ID = /\b(?:ses|msg|call|prt|per)_[A-Za-z0-9]+\b/g
const INV_ID = /\binv_\d+\b/g
const TOOL_ID = /\btool_\d+\b/g

const SPINNER_PLACEHOLDER = "⠿"

/** Masks volatile text while preserving the rest of the span. */
export const maskScreenText = (text: string): string =>
  text
    .replace(SPINNER_GLYPHS, SPINNER_PLACEHOLDER)
    .replace(ISO_TIMESTAMP, "<timestamp>")
    .replace(COMPOUND_DURATION, "<duration>")
    .replace(DURATION, "<duration>")
    .replace(CLOCK_TIME, "<time>")
    .replace(PREFIXED_ID, "<id>")
    .replace(INV_ID, "<id>")
    .replace(TOOL_ID, "<id>")

const sameColor = (left: Color, right: Color) =>
  left === right ||
  (left.length === right.length && left.every((value, index) => value === right[index]))

interface Cell {
  readonly char: string
  readonly fg: Color
  readonly bg: Color
  readonly attributes: number
}

interface StyledText {
  text: string
  readonly fg: Color
  readonly bg: Color
  readonly attributes: number
}

function normalizeLine(spans: Spans) {
  const cells: Cell[] = []
  for (const span of spans) {
    for (const char of span.text) {
      cells.push({
        char,
        fg: span.fg,
        bg: span.bg,
        attributes: span.attributes,
      })
    }
  }
  while (cells.length > 0 && cells[cells.length - 1]!.char === " ") cells.pop()
  const groups: StyledText[] = []
  for (const cell of cells) {
    const previous = groups[groups.length - 1]
    if (
      previous !== undefined &&
      previous.attributes === cell.attributes &&
      sameColor(previous.fg, cell.fg) &&
      sameColor(previous.bg, cell.bg)
    ) {
      previous.text += cell.char
    } else {
      groups.push({
        text: cell.char,
        fg: cell.fg,
        bg: cell.bg,
        attributes: cell.attributes,
      })
    }
  }
  return groups.map((group) => [
    maskScreenText(group.text),
    [...group.fg],
    [...group.bg],
    group.attributes,
  ])
}

export const sha256Hex = (data: string | Uint8Array): string =>
  createHash("sha256").update(data).digest("hex")

/**
 * Deterministic screen hash: sha256 over each line's styled spans after
 * trailing blank cells are trimmed and volatile text (spinners, durations,
 * clocks, timestamps and ids) is masked.
 */
export function screenHash(frame: Frame): string {
  const normalized = frame.lines.map((line) => normalizeLine(line.spans))
  return `sha256:${sha256Hex(JSON.stringify(normalized))}`
}

/** Content hash of image bytes, using the same prefixed form as screenHash. */
export function imageHash(bytes: Uint8Array): string {
  return `sha256:${sha256Hex(bytes)}`
}
