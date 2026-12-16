import { Effect } from "effect"
import { OpenCodeDriver, Terminal, tui } from "opencode-drive"

// OPENCODE_DEV=/path/to/opencode OPENCODE_DRIVE_MEDIA_DIR=$PWD/.drive-output \
//   bun run drive run test/manual/pointer-demo.ts
// Real production devtools controls; no simulated model calls or visual hover substitutes.
export default OpenCodeDriver.use({
  opencode: { dev: process.env.OPENCODE_DEV, compatibility: "required" },
  hosts: {
    tui: tui({ recording: true, pointerOverlay: true, viewport: { cols: 100, rows: 30 } }),
  },
  tuiConfig: { theme: { name: "opencode", mode: "dark" } },
  keepArtifacts: true,
}, ({ hosts, artifacts }) => Effect.gen(function* () {
  console.log("artifacts:", artifacts)
  const recording = hosts.tui.recording
  if (!recording) return yield* Effect.fail(new Error("recording required"))
  yield* hosts.tui.waitFor("Simulated Model")
  yield* hosts.tui.mouse({ action: "move", x: 80, y: 14 })
  yield* recording.mark("Target-relative click opens the production Theme panel")
  yield* Effect.sleep(800)
  yield* hosts.tui.mouse({ action: "move", x: 16, y: 29 })
  yield* Effect.sleep(500)
  const theme = (yield* hosts.tui.state()).elements.find((element) => element.x === 16 && element.y === 29 && element.width === 7)
  if (!theme) return yield* Effect.fail(new Error("Theme toolbar element unavailable"))
  yield* recording.mark("Target-relative click opens Theme; pointer lands on the actual cell")
  yield* hosts.tui.click(theme, { x: 3, y: 0 })
  yield* hosts.tui.waitFor("Switch to light")
  const before = yield* hosts.tui.capture()
  const light = locate(before, "Switch to light")
  yield* Effect.sleep(350)
  yield* hosts.tui.mouse({ action: "move", ...light })
  yield* recording.mark("Real hover highlights the action without clicking")
  yield* hosts.tui.waitFor(() => hosts.tui.capture().pipe(Effect.map((hover) =>
    background(before, light.x, light.y) !== background(hover, light.x, light.y))), { timeout: 2_000 })
  console.log("hover screenshot:", yield* hosts.tui.screenshot("pointer-hover"))
  yield* Effect.sleep(700)
  yield* recording.mark("Mouse leaves the action; native hover clears without clicking")
  const selected = yield* hosts.tui.capture()
  yield* hosts.tui.mouse({ action: "move", x: 80, y: 14 })
  yield* hosts.tui.waitFor(() => hosts.tui.capture().pipe(Effect.map((outside) =>
    background(selected, light.x, light.y) !== background(outside, light.x, light.y))), { timeout: 2_000 })
  console.log("leave screenshot:", yield* hosts.tui.screenshot("pointer-leave"))
  yield* Effect.sleep(800)
  yield* hosts.tui.mouse({ action: "move", ...light })
  yield* Effect.sleep(350)
  yield* recording.mark("Native down / up — nearby clicks keep the cursor visible")
  yield* hosts.tui.mouse({ action: "down", ...light })
  yield* hosts.tui.mouse({ action: "up", ...light })
  yield* hosts.tui.waitFor("Switch to dark")
  yield* Effect.sleep(750)
  const dark = locate(yield* hosts.tui.capture(), "Switch to dark")
  yield* hosts.tui.mouse({ action: "down", ...dark })
  yield* hosts.tui.mouse({ action: "up", ...dark })
  yield* hosts.tui.waitFor("Switch to light")
  yield* Effect.sleep(1_000)
  yield* recording.mark("The recorded pointer fades; real input timing is unchanged")
  yield* Effect.sleep(1_200)
  yield* hosts.tui.mouse({ action: "down", x: 19, y: 29 })
  yield* hosts.tui.mouse({ action: "up", x: 19, y: 29 })
  yield* recording.mark("Narrow viewport — input and pointer use the resized terminal")
  yield* hosts.tui.resize({ cols: 70, rows: 24 })
  yield* Effect.sleep(500)
  yield* hosts.tui.mouse({ action: "move", x: 19, y: 23 })
  yield* Effect.sleep(350)
  yield* hosts.tui.mouse({ action: "down", x: 19, y: 23 })
  yield* hosts.tui.mouse({ action: "up", x: 19, y: 23 })
  yield* hosts.tui.waitFor("Switch to light")
  yield* Effect.sleep(1_400)
  console.log("video:", yield* recording.finish())
}))

function locate(frame: Terminal.CapturedFrame, text: string) {
  const row = frame.lines.findIndex((line) => line.spans.map((span) => span.text).join("").includes(text))
  if (row < 0) throw new Error(`missing text: ${text}`)
  const line = frame.lines[row]?.spans.map((span) => span.text).join("") ?? ""
  // Click the action's blank area rather than beginning native text selection.
  return { x: line.indexOf(text) + text.length + 2, y: row }
}

function background(frame: Terminal.CapturedFrame, x: number, y: number) {
  let column = 0
  for (const span of frame.lines[y]?.spans ?? []) {
    column += span.width
    if (column > x) return JSON.stringify(span.bg)
  }
  throw new Error("cell outside frame")
}
