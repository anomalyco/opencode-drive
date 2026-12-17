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
    // A complete quoted suggestion (closing quote present) masks across
    // styled spans, e.g. a dim prompt followed by a differently styled hint.
    // A truncated hint without its closing quote stays bounded to the starting
    // style so adjacent panels styled differently are not swallowed.
    if (uniformStyle && !match[0].endsWith('"')) {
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

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
])

const rotl = (value: number, bits: number) =>
  ((value << bits) | (value >>> (32 - bits))) >>> 0

/** Synchronous SHA-256 that works in browsers and Node/Bun without node:crypto. */
function sha256Bytes(data: Uint8Array): Uint8Array {
  const bitLength = data.length * 8
  const paddedLength = ((data.length + 9 + 63) >> 6) << 6
  const padded = new Uint8Array(paddedLength)
  padded.set(data)
  padded[data.length] = 0x80
  const view = new DataView(padded.buffer)
  view.setUint32(paddedLength - 8, Math.floor(bitLength / 0x100000000), false)
  view.setUint32(paddedLength - 4, bitLength >>> 0, false)

  const hash = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ])
  const words = new Uint32Array(64)
  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let index = 0; index < 16; index += 1)
      words[index] = view.getUint32(offset + index * 4, false)
    for (let index = 16; index < 64; index += 1) {
      const a = words[index - 15]!
      const b = words[index - 2]!
      const s0 = (rotl(a, 7) ^ rotl(a, 18) ^ (a >>> 3)) >>> 0
      const s1 = (rotl(b, 17) ^ rotl(b, 19) ^ (b >>> 10)) >>> 0
      words[index] = (words[index - 16]! + s0 + words[index - 7]! + s1) >>> 0
    }
    let a = hash[0]!
    let b = hash[1]!
    let c = hash[2]!
    let d = hash[3]!
    let e = hash[4]!
    let f = hash[5]!
    let g = hash[6]!
    let h = hash[7]!
    for (let index = 0; index < 64; index += 1) {
      const s1 = (rotl(e, 6) ^ rotl(e, 11) ^ rotl(e, 25)) >>> 0
      const ch = ((e & f) ^ (~e & g)) >>> 0
      const temp1 = (h + s1 + ch + SHA256_K[index]! + words[index]!) >>> 0
      const s0 = (rotl(a, 2) ^ rotl(a, 13) ^ rotl(a, 22)) >>> 0
      const maj = ((a & b) ^ (a & c) ^ (b & c)) >>> 0
      const temp2 = (s0 + maj) >>> 0
      h = g
      g = f
      f = e
      e = (d + temp1) >>> 0
      d = c
      c = b
      b = a
      a = (temp1 + temp2) >>> 0
    }
    hash[0] = (hash[0]! + a) >>> 0
    hash[1] = (hash[1]! + b) >>> 0
    hash[2] = (hash[2]! + c) >>> 0
    hash[3] = (hash[3]! + d) >>> 0
    hash[4] = (hash[4]! + e) >>> 0
    hash[5] = (hash[5]! + f) >>> 0
    hash[6] = (hash[6]! + g) >>> 0
    hash[7] = (hash[7]! + h) >>> 0
  }
  const output = new Uint8Array(32)
  const outView = new DataView(output.buffer)
  for (let index = 0; index < 8; index += 1)
    outView.setUint32(index * 4, hash[index]!, false)
  return output
}

const textEncoder = new TextEncoder()

export const sha256Hex = (data: string | Uint8Array): string => {
  const bytes = typeof data === "string" ? textEncoder.encode(data) : data
  let hex = ""
  for (const byte of sha256Bytes(bytes)) hex += byte.toString(16).padStart(2, "0")
  return hex
}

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
