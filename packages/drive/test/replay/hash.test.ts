import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { imageHash, screenHash } from "../../src/replay/index.js"
import type { Terminal } from "../../src/client/protocol.js"

const fg = [216, 216, 216, 255] as const
const bg = [8, 8, 8, 255] as const

function frame(
  text: string,
  options: { fg?: typeof fg; bg?: typeof bg; attributes?: number } = {},
): Terminal.CapturedFrame {
  return {
    cols: Math.max(1, [...text].length),
    rows: 1,
    cursor: [0, 0],
    lines: [
      {
        spans: [
          {
            text,
            fg: options.fg ?? fg,
            bg: options.bg ?? bg,
            attributes: options.attributes ?? 0,
            width: Math.max(1, [...text].length),
          },
        ],
      },
    ],
  }
}

const red = [255, 0, 0, 255] as const
const blue = [0, 0, 255, 255] as const

function spanFrame(
  spans: ReadonlyArray<{ readonly text: string; readonly color: typeof fg | typeof red | typeof blue }>,
): Terminal.CapturedFrame {
  const length = spans.reduce((total, span) => total + [...span.text].length, 0)
  return {
    cols: Math.max(1, length),
    rows: 1,
    cursor: [0, 0],
    lines: [
      {
        spans: spans.map((span) => ({
          text: span.text,
          fg: span.color,
          bg,
          attributes: 0,
          width: Math.max(1, [...span.text].length),
        })),
      },
    ],
  }
}

describe("screenHash", () => {
  it.effect("masks spinner glyphs, durations, clocks, timestamps and ids", () =>
    Effect.sync(() => {
      const base = screenHash(frame("⠋ Working 1.2s ses_abc123 12:34:56 2026-12-16T12:34:56.789Z"))
      for (const variant of [
        "⠙ Working 1.2s ses_abc123 12:34:56 2026-12-16T12:34:56.789Z",
        "⠋ Working 3.4m ses_abc123 12:34:56 2026-12-16T12:34:56.789Z",
        "⠋ Working 500ms ses_abc123 12:34:56 2026-12-16T12:34:56.789Z",
        "⠋ Working 1m 2s ses_abc123 12:34:56 2026-12-16T12:34:56.789Z",
        "⠋ Working 1.2s ses_xyz789 12:34:56 2026-12-16T12:34:56.789Z",
        "⠋ Working 1.2s ses_abc123 23:59:59 2026-12-16T12:34:56.789Z",
        "⠋ Working 1.2s ses_abc123 9:05:01 AM 2026-12-16T12:34:56.789Z",
        "⠋ Working 1.2s ses_abc123 12:34:56 2025-01-01T00:00:00Z",
      ]) {
        expect(screenHash(frame(variant))).toBe(base)
      }
      expect(screenHash(frame("⠋ msg_deadbeef call_42 prt_9 per_x inv_123 tool_7")))
        .toBe(screenHash(frame("⠋ msg_other call_99 prt_0 per_y inv_1 tool_2")))
    }),
  )

  it.effect("masks animated block bars and rotating prompt suggestions", () =>
    Effect.sync(() => {
      expect(screenHash(frame("■■■⬝⬝⬝⬝⬝ esc interrupt"))).toBe(
        screenHash(frame("■⬝⬝⬝⬝⬝⬝⬝ esc interrupt")),
      )
      expect(screenHash(frame('Ask anything… "Fix broken tests"'))).toBe(
        screenHash(frame('Ask anything… "What is the tech stack of this project?"')),
      )
      expect(screenHash(frame('Run a command… "ls -la"'))).toBe(
        screenHash(frame('Run a command… "git status"')),
      )
      expect(screenHash(frame("Ask anything…"))).not.toBe(
        screenHash(frame("Ask anything… \"x\"")),
      )
      expect(screenHash(frame("■ loading"))).not.toBe(screenHash(frame("□ loading")))
      expect(screenHash(frame("✓ Server  ○ UI  Theme"))).toBe(
        screenHash(frame("✓ Server  ⦿ UI  Theme")),
      )
      expect(screenHash(frame("✓ Server  ○ UI  Theme"))).toBe(
        screenHash(frame("✓ Server  ● UI  Theme")),
      )
      const runtimeStatus = (
        glyph: string,
        color: typeof fg | typeof red | typeof blue,
      ) =>
        spanFrame([
          { text: "✓ Server  ", color: blue },
          { text: glyph + " UI", color },
          { text: "  Theme", color: blue },
        ])
      expect(screenHash(runtimeStatus("●", red))).toBe(
        screenHash(runtimeStatus("⦿", fg)),
      )
      expect(screenHash(runtimeStatus("●", red))).toBe(
        screenHash(runtimeStatus("○", blue)),
      )
      expect(screenHash(frame("                   ⠋ Finishing startup…"))).toBe(
        screenHash(frame("")),
      )
      expect(screenHash(frame("                   ⠋ Loading plugins…"))).toBe(
        screenHash(frame("")),
      )
    }),
  )

  it.effect("masks default one-cell spinner glyphs but not UI chrome", () =>
    Effect.sync(() => {
      expect(screenHash(frame("▪ loading"))).toBe(screenHash(frame("▫ loading")))
      expect(screenHash(frame("⋯ loading"))).toBe(screenHash(frame("⠋ loading")))
      // Checkboxes, progress bars and borders are static screen content.
      expect(screenHash(frame("□ loading"))).not.toBe(screenHash(frame("■ loading")))
      expect(screenHash(frame("█ bar"))).not.toBe(screenHash(frame("░ bar")))
      expect(screenHash(frame("▀ top"))).not.toBe(screenHash(frame("▄ top")))
    }),
  )

  it.effect("masks volatile tokens across styled spans", () =>
    Effect.sync(() => {
      const split = (first: string, second: string) =>
        spanFrame([
          { text: first, color: red },
          { text: second, color: blue },
        ])
      expect(screenHash(split("ses_", "abc123"))).toBe(screenHash(split("ses_", "xyz789")))
      expect(screenHash(split("1.2", "s"))).toBe(screenHash(split("3.4", "s")))
      expect(screenHash(split("12:", "34"))).toBe(screenHash(split("23:", "59")))
      expect(screenHash(split("2026-12-16T12:", "34:56Z"))).toBe(
        screenHash(split("2025-01-01T00:", "00:00Z")),
      )
    }),
  )

  it.effect("produces different hashes for different text and colours", () =>
    Effect.sync(() => {
      expect(screenHash(frame("hello"))).not.toBe(screenHash(frame("world")))
      expect(screenHash(frame("step 1"))).not.toBe(screenHash(frame("step 2")))
      expect(screenHash(frame("hello", { fg: [255, 0, 0, 255] as const }))).not.toBe(screenHash(frame("hello")))
      expect(screenHash(frame("hello", { bg: [0, 0, 255, 255] as const }))).not.toBe(screenHash(frame("hello")))
      expect(screenHash(frame("hello", { attributes: 1 }))).not.toBe(screenHash(frame("hello")))
    }),
  )

  it.effect("trims trailing blank cells and uses the sha256 prefix", () =>
    Effect.sync(() => {
      expect(screenHash(frame("hello   "))).toBe(screenHash(frame("hello")))
      expect(screenHash(frame("hello"))).toMatch(/^sha256:[0-9a-f]{64}$/)
    }),
  )

  it.effect("hashes image bytes deterministically", () =>
    Effect.sync(() => {
      const bytes = new Uint8Array([137, 80, 78, 71])
      expect(imageHash(bytes)).toBe(imageHash(new Uint8Array([137, 80, 78, 71])))
      expect(imageHash(bytes)).not.toBe(imageHash(new Uint8Array([137, 80, 78, 72])))
      expect(imageHash(bytes)).toMatch(/^sha256:[0-9a-f]{64}$/)
    }),
  )
})
