import { createHash } from "node:crypto"
import type { Terminal } from "../client/protocol.js"

type Frame = Terminal.CapturedFrame
type Spans = Frame["lines"][number]["spans"]
type Span = Spans[number]
type Color = Span["fg"]

// OpenCode's default spinner frames, the animations-off/still glyph, and the
// default one-cell seed frames. Other one-cell motion presets reuse common UI
// chrome (checkboxes, block bars, borders), so masking them would collapse
// distinct screens.
const SPINNER_GLYPHS = /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏▪▫⋯]/gu
// The session activity bar is an 8-cell knight-rider sweep immediately followed
// by the "esc interrupt" hint. Require that line-start spinner context (and its
// fixed width) so static bars, meters and two-cell indicators are not masked.
const BLOCK_SPINNER = /(?<=^[ \t]*)[■⬝]{8}(?= esc interrupt\b)/gm
const SPINNER_FG: Color = [128, 128, 128, 255]
// The composer rotates a random example prompt after "Ask anything…". A hint
// truncated by a narrow width has no closing quote, so stop the unclosed body
// at borders, two spaces, line breaks, or a style change, and bound its length.
const ASK_SUGGESTION =
  /Ask anything… "(?:[^"│┃║╭╮╰╯─━\r\n]{0,160}?)(?:"|(?=[ \t]{2})|(?=[│┃║╭╮╰╯─━\r\n])|$)/g
const COMMAND_SUGGESTION =
  /Run a command… "(?:[^"│┃║╭╮╰╯─━\r\n]{0,160}?)(?:"|(?=[ \t]{2})|(?=[│┃║╭╮╰╯─━\r\n])|$)/g
// Devtools runtime status reflects event-loop delay, not screen content. Only
// mask the status item in the devtools Server row, and only a whole "UI" word.
const RUNTIME_STATUS = /(?<=Server[ \t]+)[○⦿●] UI\b/g
const RUNTIME_STATUS_FG: Color = [128, 128, 128, 255]
// The startup overlay appears only when startup crosses a timer threshold. It
// occupies a spinner line (indented or spinner-prefixed), never a plain log line.
const STARTUP_OVERLAY =
  /(?:^[ \t]+⠿?|^[ \t]*⠿)[ \t]*(?:Finishing startup…|Loading plugins…)[ \t]*$/gmu

const ISO_TIMESTAMP = /\d{4}-\d{2}-\d{2}T[\d:.]+Z?/g
const COMPOUND_DURATION = /\b\d+m \d+s\b/g
const DURATION = /\b\d+(\.\d+)?(?:ms|s|m)\b/g
const CLOCK_TIME = /\b\d{1,2}:\d{2}(:\d{2})?(\s*[AP]M)?\b/g
const PREFIXED_ID = /\b(?:ses|msg|call|prt|per)_[A-Za-z0-9]+\b/g
const INV_ID = /\binv_\d+\b/g
const TOOL_ID = /\btool_\d+\b/g

const SPINNER_PLACEHOLDER = "⠿"

const MASK_RULES: ReadonlyArray<{
  readonly pattern: RegExp
  readonly replacement: string
  readonly normalizeStyle?: (cell: Cell) => Cell
  readonly uniformStyle?: boolean
}> = [
  { pattern: SPINNER_GLYPHS, replacement: SPINNER_PLACEHOLDER },
  {
    pattern: BLOCK_SPINNER,
    replacement: SPINNER_PLACEHOLDER,
    normalizeStyle: (cell) => ({ ...cell, fg: SPINNER_FG, attributes: 0 }),
  },
  {
    pattern: ASK_SUGGESTION,
    replacement: "Ask anything… \"<suggestion>\"",
    uniformStyle: true,
  },
  {
    pattern: COMMAND_SUGGESTION,
    replacement: "Run a command… \"<command>\"",
    uniformStyle: true,
  },
  {
    pattern: RUNTIME_STATUS,
    replacement: "○ UI",
    normalizeStyle: (cell) => ({ ...cell, fg: RUNTIME_STATUS_FG, attributes: 0 }),
  },
  { pattern: STARTUP_OVERLAY, replacement: "" },
  { pattern: ISO_TIMESTAMP, replacement: "<timestamp>" },
  { pattern: COMPOUND_DURATION, replacement: "<duration>" },
  { pattern: DURATION, replacement: "<duration>" },
  { pattern: CLOCK_TIME, replacement: "<time>" },
  { pattern: PREFIXED_ID, replacement: "<id>" },
  { pattern: INV_ID, replacement: "<id>" },
  { pattern: TOOL_ID, replacement: "<id>" },
]

/** Masks volatile text while preserving the rest of the span. */
export const maskScreenText = (text: string): string => {
  let masked = text
  for (const rule of MASK_RULES) {
    rule.pattern.lastIndex = 0
    masked = masked.replace(rule.pattern, rule.replacement)
  }
  return masked
}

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

const sameStyle = (left: Cell, right: Cell) =>
  left.attributes === right.attributes &&
  sameColor(left.fg, right.fg) &&
  sameColor(left.bg, right.bg)

function applyMaskRule(
  cells: ReadonlyArray<Cell>,
  pattern: RegExp,
  replacement: string,
  normalizeStyle?: (cell: Cell) => Cell,
  uniformStyle = false,
): Cell[] {
  const starts: number[] = []
  let text = ""
  for (const cell of cells) {
    starts.push(text.length)
    text += cell.char
  }
  const matches: Array<{ readonly start: number; readonly end: number }> = []
  pattern.lastIndex = 0
  for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) {
    if (match[0] === "") {
      pattern.lastIndex += 1
      continue
    }
    const start = starts.indexOf(match.index)
    if (start === -1) continue
    let end = start
    const matchEnd = match.index + match[0].length
    while (end < cells.length && starts[end]! < matchEnd) end += 1
    if (uniformStyle) {
      const style = cells[start]!
      let bounded = start + 1
      while (bounded < end && sameStyle(cells[bounded]!, style)) bounded += 1
      end = bounded
    }
    matches.push({ start, end })
  }
  if (matches.length === 0) return [...cells]
  const result: Cell[] = []
  let cursor = 0
  for (const match of matches) {
    if (match.start < cursor) continue
    for (let index = cursor; index < match.start; index += 1)
      result.push(cells[index]!)
    const matched = cells[match.start]!
    const style = normalizeStyle === undefined ? matched : normalizeStyle(matched)
    for (const char of replacement)
      result.push({
        char,
        fg: style.fg,
        bg: style.bg,
        attributes: style.attributes,
      })
    cursor = match.end
  }
  for (let index = cursor; index < cells.length; index += 1)
    result.push(cells[index]!)
  return result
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
  let masked: ReadonlyArray<Cell> = cells
  for (const rule of MASK_RULES)
    masked = applyMaskRule(
      masked,
      rule.pattern,
      rule.replacement,
      rule.normalizeStyle,
      rule.uniformStyle,
    )
  const groups: StyledText[] = []
  for (const cell of masked) {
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
    group.text,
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
 * clocks, timestamps and ids) is masked across the full line text.
 */
export function screenHash(frame: Frame): string {
  const normalized = frame.lines.map((line) => normalizeLine(line.spans))
  return `sha256:${sha256Hex(JSON.stringify(normalized))}`
}

/** Content hash of image bytes, using the same prefixed form as screenHash. */
export function imageHash(bytes: Uint8Array): string {
  return `sha256:${sha256Hex(bytes)}`
}
