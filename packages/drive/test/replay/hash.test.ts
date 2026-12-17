import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { imageHash, maskScreenText, screenHash } from "../../src/replay/index.js"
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
const green = [0, 255, 0, 255] as const
type TestColor = typeof fg | typeof red | typeof blue | typeof green

function spanFrame(
  spans: ReadonlyArray<{
    readonly text: string
    readonly color: TestColor
    readonly attributes?: number
  }>,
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
          attributes: span.attributes ?? 0,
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

  it.effect("treats block activity bars as volatile but keeps static bars and meters", () =>
    Effect.sync(() => {
      const phaseA = spanFrame([
        { text: "■■■", color: red },
        { text: "⬝⬝⬝⬝⬝ esc interrupt", color: fg },
      ])
      const phaseB = spanFrame([
        { text: "⬝⬝", color: fg },
        { text: "■■■", color: red },
        { text: "⬝⬝⬝ esc interrupt", color: fg },
      ])
      expect(screenHash(phaseA)).toBe(screenHash(phaseB))
      const captureA = spanFrame([
        { text: "   ", color: fg },
        { text: "■■■", color: blue },
        { text: "⬝⬝⬝⬝⬝ esc interrupt", color: fg },
      ])
      const captureB = spanFrame([
        { text: "   ", color: fg },
        { text: "⬝⬝", color: fg },
        { text: "■■■", color: red },
        { text: "⬝⬝⬝ esc interrupt", color: fg },
      ])
      expect(screenHash(captureA)).toBe(screenHash(captureB))
      // Static meters, bar lengths and two-cell indicators are distinct screens.
      expect(screenHash(frame("Context: ⬝⬝⬝⬝⬝⬝⬝⬝"))).not.toBe(
        screenHash(frame("Context: ■■■■⬝⬝⬝⬝")),
      )
      expect(screenHash(frame("Context: ■■■■⬝⬝⬝⬝"))).not.toBe(
        screenHash(frame("Context: ■■■■■■■■")),
      )
      expect(screenHash(frame("Context: ⬝⬝⬝⬝⬝⬝⬝⬝"))).not.toBe(
        screenHash(frame("Context: ■■■■■■■■")),
      )
      expect(screenHash(frame("src/index.ts  ■■"))).not.toBe(
        screenHash(frame("src/index.ts  ■■■■■■■■■■■■■■■■")),
      )
      expect(screenHash(frame("Active: ■■"))).not.toBe(screenHash(frame("Active: ⬝⬝")))
    }),
  )

  it.effect("masks complete composer suggestions split across styled spans", () =>
    Effect.sync(() => {
      const twoSpan = (hint: string) =>
        spanFrame([
          { text: "Ask anything… ", color: fg },
          { text: `"${hint}"`, color: blue },
        ])
      expect(screenHash(twoSpan("Fix broken tests"))).toBe(
        screenHash(twoSpan("What is the tech stack of this project?")),
      )
      const command = (hint: string) =>
        spanFrame([
          { text: "Run a command… ", color: fg },
          { text: `"${hint}"`, color: blue },
        ])
      expect(screenHash(command("ls -la"))).toBe(
        screenHash(command("git status")),
      )
    }),
  )

  it.effect("bounds prompt suggestion masking to the hint text", () =>
    Effect.sync(() => {
      // Real rotating prompt/command placeholders still collapse.
      expect(screenHash(frame('Ask anything… "Fix broken tests"'))).toBe(
        screenHash(frame('Ask anything… "What is the tech stack of this project?"')),
      )
      expect(screenHash(frame('Run a command… "ls -la"'))).toBe(
        screenHash(frame('Run a command… "git status"')),
      )
      const truncated = (hint: string) =>
        spanFrame([
          { text: "│ ", color: blue },
          { text: `Ask anything… "${hint} `, color: fg },
          { text: "│  main  ✓ 0 errors │", color: green },
        ])
      expect(screenHash(truncated("Fix broken tests…"))).toBe(
        screenHash(truncated("What is the tech…")),
      )
      // A truncated hint stops before differing sidebars and error badges.
      const sidebar = (rest: string, restColor: TestColor) =>
        spanFrame([
          { text: "│ ", color: blue },
          { text: 'Ask anything… "What is the tech stack… ', color: fg },
          { text: rest, color: restColor },
        ])
      expect(screenHash(sidebar("│  main  ✓ 0 errors │", green))).not.toBe(
        screenHash(sidebar("│  dev   ● 3 errors │", red)),
      )
      const styleSplit = (rest: string, restColor: TestColor) =>
        spanFrame([
          { text: 'Ask anything… "What is the tech stack… ', color: fg },
          { text: rest, color: restColor },
        ])
      expect(screenHash(styleSplit("SYNCED", green))).not.toBe(
        screenHash(styleSplit("FAILED", red)),
      )
      const spaced = (rest: string) =>
        spanFrame([
          { text: 'Ask anything… "What is the tech stack…  ', color: fg },
          { text: rest, color: green },
        ])
      expect(screenHash(spaced("main"))).not.toBe(screenHash(spaced("dev")))
      // An adjacent panel's quoted text is not swallowed by the truncated hint.
      expect(screenHash(frame('│ Ask anything… "What is the tech… │ Status: "ready" │'))).not.toBe(
        screenHash(frame('│ Ask anything… "Explain this repo… │ Error:  "ready" │')),
      )
      // Exported text masking stops at borders and works per line.
      const multiline = maskScreenText('Ask anything… "What is…\nERROR: disconnected')
      expect(multiline).toContain("ERROR: disconnected")
      expect(multiline).not.toContain("What is")
      expect(maskScreenText('Ask anything… "What is the tech… │ Status: "ready" │')).toContain(
        'Status: "ready"',
      )
      expect(maskScreenText('Run a command… "git check… │ Error: "bad" │')).toContain(
        'Error: "bad"',
      )
    }),
  )

  it.effect("anchors runtime status and startup overlay masks to their UI contexts", () =>
    Effect.sync(() => {
      expect(screenHash(frame("✓ Server  ○ UI  Theme"))).toBe(
        screenHash(frame("✓ Server  ● UI  Theme")),
      )
      expect(screenHash(frame("✓ Server  ● UI  Theme"))).toBe(
        screenHash(frame("✓ Server  ⦿ UI  Theme")),
      )
      const runtimeStatus = (glyph: string, color: TestColor, attributes = 0) =>
        spanFrame([
          { text: "✓ Server  ", color: blue },
          { text: glyph + " UI", color, attributes },
          { text: "  Theme", color: blue },
        ])
      expect(screenHash(runtimeStatus("●", red))).toBe(screenHash(runtimeStatus("⦿", fg)))
      expect(screenHash(runtimeStatus("●", red, 1))).toBe(screenHash(runtimeStatus("○", blue, 0)))
      // Radio/checklist selections and UI-prefixed labels are not status chrome.
      expect(screenHash(frame("Select target:  ○ UI   ● CLI"))).not.toBe(
        screenHash(frame("Select target:  ● UI   ● CLI")),
      )
      expect(
        screenHash(
          spanFrame([
            { text: "○ ", color: fg },
            { text: "UIConfig", color: fg },
          ]),
        ),
      ).not.toBe(
        screenHash(
          spanFrame([
            { text: "● ", color: red },
            { text: "UIConfig", color: fg },
          ]),
        ),
      )
      expect(screenHash(frame("✓ Server  ○ UIConfig"))).not.toBe(
        screenHash(frame("✓ Server  ● UIConfig")),
      )
      // Overlay spinner lines collapse to an empty screen.
      expect(screenHash(frame("                   ⠋ Finishing startup…"))).toBe(
        screenHash(frame("")),
      )
      expect(screenHash(frame("                   ⠋ Loading plugins…"))).toBe(
        screenHash(frame("")),
      )
      // Plain column-0 log lines are not overlay chrome.
      expect(screenHash(frame("Loading plugins…"))).not.toBe(screenHash(frame("")))
      expect(screenHash(frame("Finishing startup…"))).not.toBe(screenHash(frame("")))
      const masked = maskScreenText("header\n   ⠋ Finishing startup…\nfooter")
      expect(masked).toContain("header")
      expect(masked).toContain("footer")
      expect(masked).not.toContain("Finishing startup")
      expect(maskScreenText("header\n   ⠋ Loading plugins…\nfooter")).not.toContain(
        "Loading plugins",
      )
      expect(maskScreenText("Loading plugins…")).toBe("Loading plugins…")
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
