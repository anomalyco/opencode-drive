import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { fileURLToPath } from "node:url"
import {
  encodeReplayArchive,
  maskScreenText,
  readReplay,
  readReplaySync,
  screenHash,
  Video,
} from "../../src/replay/index.js"

const replay = {
  format: "replay-v1" as const,
  id: "browser-run",
  source: { tool: "custom-tool", version: "1.0.0" },
  hosts: [],
  boot: { observe: {} },
  steps: [],
  outcome: { status: "pass" as const },
}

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
          fg: [216, 216, 216, 255] as [number, number, number, number],
          bg: [8, 8, 8, 255] as [number, number, number, number],
          attributes: 0,
          width: 1,
        },
      ],
    },
  ],
}

describe("browser-safe replay entry", () => {
  it("bundles opencode-drive/replay for the browser without node dependencies", async () => {
    const result = await Bun.build({
      entrypoints: [fileURLToPath(new URL("../../src/replay/index.ts", import.meta.url))],
      target: "browser",
      format: "esm",
    })
    expect(result.success).toBe(true)
    expect(result.outputs.length).toBeGreaterThan(0)
  })

  it.effect("reads archives from bytes and exposes schema, decode and hashes", () =>
    Effect.gen(function* () {
      const frameBytes = new TextEncoder().encode(JSON.stringify(frame))
      const bytes = encodeReplayArchive({
        "replay.json": new TextEncoder().encode(JSON.stringify(replay)),
        "frames/frame.json": frameBytes,
        "shots/shot.png": new Uint8Array([137, 80, 78, 71]),
        "videos/tui.mp4": new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112]),
      })
      const archive = yield* readReplay(bytes)
      expect(archive.path).toBeUndefined()
      expect(archive.replay.id).toBe("browser-run")
      expect(archive.replay.source.tool).toBe("custom-tool")
      expect(archive.readFrame("frames/frame.json")?.cols).toBe(1)
      expect(archive.readShot("shots/shot.png")).toEqual(new Uint8Array([137, 80, 78, 71]))
      expect(archive.readVideo("videos/tui.mp4")).toEqual(
        new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112]),
      )
      expect(archive.readVideo("shots/shot.png")).toBeUndefined()
      expect(Video).toBeDefined()
      expect(readReplaySync(bytes).replay).toEqual(replay)
      expect(screenHash(frame)).toMatch(/^sha256:[0-9a-f]{64}$/)
      expect(maskScreenText("1.2s")).toBe("<duration>")
      expect(
        Effect.runSync(Effect.exit(readReplay(new TextEncoder().encode("not a zip")))),
      ).toMatchObject({ _tag: "Failure" })
    }),
  )
})
