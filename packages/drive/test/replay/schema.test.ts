import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import {
  decodeReplay,
  decodeTerminalFrameSync,
  encodeReplay,
  type Replay,
} from "../../src/replay/index.js"

const exampleOne: Replay = {
  format: "replay-v1",
  id: "run-7f3a",
  source: { tool: "drive", version: "2.6.0", script: "examples/patch.ts" },
  hosts: [
    {
      id: "tui",
      kind: "opencode-tui",
      surface: "terminal",
      meta: {
        revision: "7a49bbe3",
        renderer: "ts",
        viewport: { cols: 118, rows: 34 },
      },
    },
    {
      id: "llm",
      kind: "service",
      meta: { provider: "simulation", model: "claude-opus-5-5" },
    },
  ],
  boot: {
    observe: {
      tui: {
        screenshot: "shots/a1.png",
        frame: "frames/0c.json",
        screenHash: "sha256:11",
        settled: true,
      },
    },
  },
  steps: [
    {
      action: { host: "tui", op: "submit", args: { text: "Patch src/value.ts" } },
      observe: {
        tui: {
          screenshot: "shots/b2.png",
          frame: "frames/1d.json",
          screenHash: "sha256:22",
          settled: false,
        },
      },
      tStartNs: "120000000",
      tEndNs: "140000000",
    },
    {
      action: {
        host: "llm",
        op: "respond",
        args: {
          call: "llm#1",
          outputs: [
            {
              type: "toolCall",
              id: "call_patch",
              name: "patch",
              input: { path: "src/value.ts" },
            },
            { type: "finish", reason: "tool-calls" },
          ],
        },
      },
      label: "permission-prompt",
      observe: {
        tui: {
          screenshot: "shots/c3.png",
          frame: "frames/2e.json",
          screenHash: "sha256:33",
          settled: true,
        },
      },
      tStartNs: "141000000",
      tEndNs: "812000000",
      meta: { waits: ["text: Allow once"], requestId: "ex_4f2", status: "completed" },
    },
    {
      action: { host: "tui", op: "enter" },
      observe: {
        tui: {
          screenshot: "shots/d4.png",
          frame: "frames/3f.json",
          screenHash: "sha256:44",
          settled: true,
        },
      },
    },
  ],
  outcome: { status: "pass" },
}

const exampleTwo: Replay = {
  format: "replay-v1",
  id: "run-91c0",
  source: { tool: "drive", version: "2.6.0", script: "examples/two-clients.ts" },
  hosts: [
    {
      id: "alice",
      kind: "opencode-tui",
      surface: "terminal",
      meta: { viewport: { cols: 118, rows: 34 } },
    },
    {
      id: "bob",
      kind: "opencode-tui",
      surface: "terminal",
      meta: { viewport: { cols: 118, rows: 34 } },
    },
    { id: "llm", kind: "service" },
    { id: "server", kind: "opencode-server", key: false },
  ],
  boot: {
    observe: {
      alice: { screenHash: "sha256:a0", screenshot: "shots/a0.png" },
    },
  },
  steps: [
    {
      action: { host: "env", op: "start", args: { kind: "start", host: "bob" } },
      observe: {
        alice: { screenHash: "sha256:a0", screenshot: "shots/a0.png" },
        bob: { screenHash: "sha256:b0", screenshot: "shots/b0.png" },
      },
    },
    {
      action: { host: "alice", op: "submit", args: { text: "hello" } },
      observe: {
        alice: { screenHash: "sha256:a1", screenshot: "shots/a1.png", settled: false },
        bob: { screenHash: "sha256:b0", screenshot: "shots/b0.png", settled: false },
      },
    },
    {
      action: {
        host: "llm",
        op: "respond",
        args: {
          call: "llm#1",
          outputs: [
            { type: "text", text: "Hi." },
            { type: "finish", reason: "stop" },
          ],
        },
      },
      observe: {
        alice: { screenHash: "sha256:a2", screenshot: "shots/a2.png" },
        bob: { screenHash: "sha256:b1", screenshot: "shots/b1.png" },
      },
    },
    {
      action: { host: "env", op: "restart", args: { kind: "restart", host: "server" } },
      observe: {
        alice: { screenHash: "sha256:a3", screenshot: "shots/a3.png" },
        bob: { screenHash: "sha256:b2", screenshot: "shots/b2.png" },
      },
    },
  ],
  outcome: { status: "pass" },
}

describe("replay-v1 schema", () => {
  it.effect("round-trips example 1 (one TUI and the fake LLM)", () =>
    Effect.gen(function* () {
      const decoded = yield* decodeReplay(exampleOne)
      expect(decoded).toEqual(exampleOne)
      const encoded = yield* encodeReplay(decoded)
      expect(encoded).toEqual(exampleOne)
    }),
  )

  it.effect("round-trips example 2 (second client started mid-run)", () =>
    Effect.gen(function* () {
      const decoded = yield* decodeReplay(exampleTwo)
      expect(decoded).toEqual(exampleTwo)
      const encoded = yield* encodeReplay(decoded)
      expect(encoded).toEqual(exampleTwo)
    }),
  )

  it.effect("accepts env lifecycle start/stop and rounds of two or more", () =>
    Effect.gen(function* () {
      const replay: Replay = {
        ...exampleTwo,
        steps: [
          {
            action: { host: "env", op: "start", args: { host: "bob" } },
            observe: {},
          },
          {
            action: { host: "env", op: "stop", args: { host: "bob" } },
            observe: {},
          },
          {
            action: {
              round: [
                { host: "alice", op: "enter" },
                { host: "bob", op: "enter" },
              ],
            },
            observe: {},
          },
        ],
      }
      const decoded = yield* decodeReplay(replay)
      expect(decoded.steps).toHaveLength(3)
    }),
  )

  it.effect("rejects a round with fewer than two actions", () =>
    Effect.gen(function* () {
      const invalid = {
        ...exampleTwo,
        steps: [
          {
            action: { round: [{ host: "alice", op: "enter" }] },
            observe: {},
          },
        ],
      }
      const exit = yield* Effect.exit(decodeReplay(invalid))
      expect(Exit.isFailure(exit)).toBe(true)
    }),
  )

  it.effect("accepts any source tool string and rejects unknown formats", () =>
    Effect.gen(function* () {
      const customTool = { ...exampleOne, source: { tool: "replay-merger", version: "1" } }
      const decoded = yield* decodeReplay(customTool)
      expect(decoded.source.tool).toBe("replay-merger")
      const badFormat = { ...exampleOne, format: "replay-v2" }
      expect(Exit.isFailure(yield* Effect.exit(decodeReplay(badFormat)))).toBe(true)
    }),
  )

  it.effect("accepts optional videos and observation videoAtMs additively", () =>
    Effect.gen(function* () {
      const replay: Replay = {
        ...exampleOne,
        boot: {
          observe: {
            tui: {
              screenshot: "shots/a1.png",
              frame: "frames/0c.json",
              screenHash: "sha256:11",
              videoAtMs: 125.5,
              settled: true,
            },
          },
        },
        videos: [
          {
            host: "tui",
            path: "videos/tui.mp4",
            mime: "video/mp4",
            tStartNs: "1000000",
            durationMs: 2500.5,
            meta: { renderer: "ts" },
          },
        ],
      }
      const decoded = yield* decodeReplay(replay)
      expect(decoded.videos).toEqual(replay.videos)
      expect(decoded.boot.observe.tui?.videoAtMs).toBe(125.5)
      expect(yield* encodeReplay(decoded)).toEqual(replay)
      // Old producers without videos/videoAtMs still decode unchanged.
      const old = yield* decodeReplay(exampleOne)
      expect(old.videos).toBeUndefined()
      expect(old.boot.observe.tui?.videoAtMs).toBeUndefined()
    }),
  )

  it.effect("decodes opencode-terminal-frame-v1 terminal frames", () =>
    Effect.gen(function* () {
      const frame = {
        format: "opencode-terminal-frame-v1" as const,
        cols: 1,
        rows: 1,
        cursor: [0, 0] as [number, number],
        lines: [
          {
            spans: [
              {
                text: "x",
                fg: [1, 2, 3, 255] as [number, number, number, number],
                bg: [4, 5, 6, 255] as [number, number, number, number],
                attributes: 0,
                width: 1,
              },
            ],
          },
        ],
      }
      expect(decodeTerminalFrameSync(frame)).toEqual(frame)
      expect(() =>
        decodeTerminalFrameSync({ ...frame, format: "opencode-terminal-frame-v2" }),
      ).toThrow()
    }),
  )
})
