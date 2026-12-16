import { statSync } from "node:fs"
import { Effect } from "effect"
import { Llm, OpenCodeDriver, gui, llm } from "opencode-drive"

// Run against a built Rune app or a rune-desktop checkout (built first):
//   OPENCODE_DEV="$OPENCODE_DEV" RUNE_DESKTOP="$RUNE_DESKTOP" \
//     opencode-drive run test/manual/rune-smoke.ts
// RUNE_DESKTOP is a built `opencode-desktop` binary or a `rune-desktop` checkout directory.
// Each Rune launch keeps its own endpoint, manifest and logs under `<artifacts>/hosts/gui/`.
// With RUNE_SMOKE_HOLD=<file> set, the script waits (up to 2 minutes) for that file before it ends.
const LINES = Array.from({ length: 80 }, (_, i) => `SMOKE_LINE_${String(i).padStart(3, "0")}`)
const RUNE_DESKTOP = process.env.RUNE_DESKTOP

export default OpenCodeDriver.use({
  opencode: { dev: process.env.OPENCODE_DEV },
  hosts: {
    desktop: RUNE_DESKTOP === undefined
      ? gui()
      : statSync(RUNE_DESKTOP).isDirectory()
        ? gui({ checkout: RUNE_DESKTOP })
        : gui({ binary: RUNE_DESKTOP }),
    llm: llm(),
  },
  project: {
    git: true,
    files: { "README.md": "# Rune smoke test\n" },
  },
}, ({ hosts }) =>
    Effect.gen(function* () {
      const check = (ok: boolean, message: string) =>
        ok ? Effect.sync(() => console.log(`ok: ${message}`)) : Effect.die(new Error(`failed: ${message}`))

      // A chord in the composer: Ctrl+A (Cmd+A on macOS, `super`) selects the draft, Backspace clears it.
      yield* hosts.desktop.type("draft to clear")
      yield* hosts.desktop.waitFor("draft to clear")
      yield* hosts.desktop.press("a", process.platform === "darwin" ? { super: true } : { ctrl: true })
      yield* hosts.desktop.press("backspace")
      yield* check(!(yield* hosts.desktop.matches("draft to clear")), "ui.press chord selected and cleared the draft")
      // An unknown key name is refused rather than typed.
      const unknown = yield* hosts.desktop.press("notakey").pipe(Effect.flip)
      yield* check(String(unknown.message).includes("unknown key"), `ui.press refuses unknown key names (${unknown.message})`)

      const draft = Effect.map(hosts.desktop.snapshot(), (snapshot) => snapshot.nodes.find((n) => n.id === "prompt")?.label ?? "")
      const clear = Effect.andThen(hosts.desktop.press("a", process.platform === "darwin" ? { super: true } : { ctrl: true }), hosts.desktop.press("backspace"))
      // Arrows move the composer's caret: left within a line, up and down between lines.
      yield* hosts.desktop.type("abc")
      yield* hosts.desktop.press("left")
      yield* hosts.desktop.press("arrow_left")
      yield* hosts.desktop.type("X")
      yield* check((yield* draft) === "aXbc", "ui.press left and arrow_left moved the caret")
      yield* clear
      yield* hosts.desktop.type("line one")
      yield* hosts.desktop.press("enter", { shift: true })
      yield* hosts.desktop.type("line two")
      yield* hosts.desktop.press("up")
      yield* hosts.desktop.type("U")
      yield* hosts.desktop.press("down")
      yield* hosts.desktop.type("D")
      const lines = yield* draft
      yield* check(lines === "line oneU\nline twoD", `ui.press up and down moved the caret between lines (${JSON.stringify(lines)})`)
      yield* clear
      // Shift+Tab moves focus back out of the composer; Tab returns it.
      yield* hosts.desktop.press("tab", { shift: true })
      yield* check(!(yield* hosts.desktop.state()).focused.editor, "ui.press shift+tab moved focus out of the composer")
      yield* hosts.desktop.press("tab")
      yield* check((yield* hosts.desktop.state()).focused.editor, "ui.press tab moved focus back to the composer")
      // A shift-click extends the selection from the caret, so typing replaces the whole draft.
      const prompt = (yield* hosts.desktop.state()).elements.find((e) => e.id === "prompt")!
      const at = (x: number, shift: boolean) => Effect.gen(function* () {
        const point = { x: Math.round(x), y: Math.round(prompt.y + prompt.height / 2), ...(shift ? { modifiers: { shift: true } } : {}) }
        yield* hosts.desktop.mouse({ action: "down", button: "left", ...point })
        yield* hosts.desktop.mouse({ action: "up", button: "left", ...point })
      })
      yield* hosts.desktop.type("hello world")
      yield* at(prompt.x + 2, false)
      yield* at(prompt.x + prompt.width - 4, false)
      yield* hosts.desktop.type("Z")
      yield* check((yield* draft) === "hello worldZ", "a plain click placed the caret")
      yield* clear
      yield* hosts.desktop.type("hello world")
      yield* at(prompt.x + 2, false)
      yield* at(prompt.x + prompt.width - 4, true)
      yield* hosts.desktop.type("Z")
      const replaced = yield* draft
      yield* check(replaced === "Z", `a shift-click extended the selection (${JSON.stringify(replaced)})`)
      yield* clear

      yield* hosts.llm.queue(Llm.text(["RUNE_SMOKE_OK", "", ...LINES.map((line, i) => `- [${line}](https://example.com/${i})`)].join("\n")))
      yield* hosts.desktop.submit("Run the Rune smoke test.")
      yield* hosts.desktop.waitFor(LINES.at(-1)!, { timeout: 30_000 })
      const node = yield* hosts.desktop.getNode({ role: "button", label: "Copy response" })
      console.log(`copy button at element ${node.element}`)

      // Scrolling: the reply's lines (links, so `ui.state` lists their bounds) move down when
      // scrolling up and back up when scrolling down.
      const positions = Effect.gen(function* () {
        yield* Effect.sleep(600)
        const snapshot = yield* hosts.desktop.snapshot()
        const state = yield* hosts.desktop.state()
        const ids = new Map(snapshot.nodes.filter((n) => n.label?.startsWith("SMOKE_LINE_")).map((n) => [n.id, n.label!] as const))
        return new Map(state.elements.flatMap((e) => ids.has(e.id ?? "") ? [[ids.get(e.id ?? "")!, e.y] as const] : []))
      })
      const shift = (before: Map<string, number>, after: Map<string, number>) => {
        const deltas = [...before].flatMap(([label, y]) => after.has(label) ? [after.get(label)! - y] : [])
        deltas.sort((a, b) => a - b)
        return deltas.length === 0 ? Number.NaN : deltas[Math.floor(deltas.length / 2)]!
      }
      const bottom = yield* positions
      yield* check(bottom.size > 0, `${bottom.size} reply lines have bounds`)
      for (let i = 0; i < 3; i++) yield* hosts.desktop.mouse({ action: "scroll", direction: "up", x: 640, y: 300 })
      const up = yield* positions
      const movedUp = shift(bottom, up)
      yield* check(movedUp > 0, `scrolling up moved the reply down by ${movedUp} points`)
      for (let i = 0; i < 3; i++) yield* hosts.desktop.mouse({ action: "scroll", direction: "down", x: 640, y: 300 })
      const down = yield* positions
      const movedDown = shift(up, down)
      yield* check(movedDown < 0, `scrolling down moved the reply up by ${-movedDown} points`)

      // Resizing: the viewport is in points, so the captured image is points times the scale.
      const before = yield* hosts.desktop.captureImage()
      yield* hosts.desktop.resize({ cols: 1000, rows: 700 })
      const resized = yield* hosts.desktop.captureImage()
      yield* check(
        resized.width === Math.round(1000 * resized.scale) && resized.height === Math.round(700 * resized.scale),
        `ui.resize to 1000x700 points captures ${resized.width}x${resized.height} pixels (was ${before.width}x${before.height})`,
      )
      yield* hosts.desktop.resize({ cols: 1280, rows: 800 })

      console.log(yield* hosts.desktop.screenshot("rune-smoke"))
      const hold = process.env.RUNE_SMOKE_HOLD
      if (hold !== undefined) {
        console.log(`rune-smoke: holding until ${hold} exists`)
        const deadline = Date.now() + 120_000
        while (!(yield* Effect.promise(() => Bun.file(hold).exists())) && Date.now() < deadline) yield* Effect.sleep(250)
      }
    }),
)
