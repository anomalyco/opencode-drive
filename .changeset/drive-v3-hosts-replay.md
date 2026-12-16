---
"opencode-drive": major
---

OpenCode Drive v3 is script-only: `opencode-drive run <script>`, `check`, and `script init` replace the live CLI, `defineScript`, and the legacy driver capabilities. Scripts declare Tear-style hosts up front and drive them through one raw `act({ host, op, args })` plus typed helpers and queries. Every run records `replay-v1` by default.

### Highlights

- **Hosts and `act`**: `OpenCodeDriver.use({ hosts }, program)` takes `tui()`, `gui()`, `llm()`, and `tool()` hosts. `ctx.hosts.<id>` exposes typed action helpers and queries; `ctx.act({ host, op, args })` performs any action, including environment lifecycle and network ops.
- **Environment lifecycle**: `env` is a reserved host with `start`, `stop`, `restart`, `network`, `cut`, and `heal` ops. `start`/`stop` work on manual client hosts and `"server"`; `restart` restarts `"server"`.
- **Replay-v1 on by default**: every run writes `replay.json` plus content-addressed frames and screenshots under `<media>/replay/`, reporting the path on `RunReport.replay`. Pass `replay: false` to opt out.
- **Script-only CLI**: `opencode-drive run script.ts`, `opencode-drive check script.ts`, and `opencode-drive script init file.ts`. `--dev`, `--gui`, `--command.*`, and all live-instance commands are removed. The OpenCode checkout is configured in the script with `opencode: { dev }` or `opencode: { command }`; the Rune app is configured on `gui({ binary | checkout })`.

### Migration notes

- **The server auto-starts.** `OpenCodeDriver.use` (and `make`) launches `"server"` before entering the program, unlike v2 `launch: "manual"`, where scripts called `server.launch()` themselves. Drop that initial launch; use `act({ host: "env", op: "stop", args: { host: "server" } })` to kill the server and `start`/`restart` to relaunch it.
- **Ambient launch environment variables are ignored.** `OPENCODE_DRIVE_DEV`, `OPENCODE_DRIVE_DEV_FORCE`, `OPENCODE_DRIVE_GUI`, `OPENCODE_DRIVE_GUI_FORCE`, and `OPENCODE_DRIVE_RUNE` no longer select targets. Configure the OpenCode checkout with `opencode: { dev }` or `opencode: { command }` on `OpenCodeDriver.use`, and the Rune app with `gui({ binary | checkout })`.
- **`gui()` keeps Rune display options and matches `tui()` targets.** `scale` and `theme` are accepted again (and recorded in host metadata), and `focus`/`click` accept numeric, `Element`, and `SemanticNode` targets with one `state()` read for numeric targets.

### Migration guide

| v2 | v3 |
| --- | --- |
| `defineScript({ project, config, tuiConfig, setup, run })` | `OpenCodeDriver.use({ project, config, tuiConfig, setup, opencode, hosts }, program)` |
| `ui`, `tui`, `tuis` (primary UI and extra TUI launches) | `tui(...)` hosts; e.g. `hosts: { alice: tui(), bob: tui({ open: "manual" }) }` |
| `llm` capability and `llm: LlmController.Options` | `llm(options?)` host declared in `hosts`, e.g. `hosts.llm.queue(...)` |
| `tools: [...]`, `tools.control/attach/take`, callback `tools(registry)` | `tool("shell" \| "webfetch" \| "websearch" \| "write" \| spec, { handle? })` hosts |
| `launch: "gui-rune"` with `rune: { ... }` | `gui({ binary \| checkout, viewport, scale, theme, env, timeout, open })` host |
| `launch: "gui"` (Electron + Playwright `Page`) | Removed; `gui()` is the Rune desktop over the image surface |
| `launch: "manual"` and server/TUI methods | `open: "manual"` on client hosts, `act({ host: "env", op: "start" \| "stop", args: { host } })` |
| `server.launch()` / `server.kill()` | `act({ host: "env", op: "start" \| "stop", args: { host: "server" } })`; `restart` restarts the server |
| `network.set(...)`, `network.killConnections()`, `network.clear()`, `network.connections()` | `act({ host: "env", op: "network", args })`, `act({ host: "env", op: "cut" })`, `act({ host: "env", op: "heal" })`, `ctx.network.connections()` |
| `tui: { recording: true }` / `tuis.launch(name, { recording: true })` | `tui({ recording: true })` host; `hosts.<id>.recording` (typed only when `recording: true`) |
| `opencode-drive start --dev <path> --script <file>` | `OpenCodeDriver.use({ opencode: { dev: "<path>" }, hosts }, program)` then `opencode-drive run <file>` |
| Live CLI: `start`, `send --command.ui.*`, `stop`, `list`, `dir`, `init`, `restart`, `prune`, `--record`, `--visible` | Removed. Write a script and run it with `opencode-drive run`; use `RunReport` for artifacts, recordings, and replay paths |
| `opencode-drive/script` export | Removed; `OpenCodeDriver` plus host builders are the public API |
| `opencode.visible` | Removed |

#### Example

Before:

```ts
import { Effect } from "effect"
import { defineScript, Llm } from "opencode-drive"

export default defineScript({
  launch: "manual",
  run: ({ server, tuis, llm }) =>
    Effect.gen(function* () {
      yield* server.launch()
      yield* llm.queue(Llm.text("Hi"))
      const alice = yield* tuis.launch("alice", { recording: true })
      yield* alice.ui.submit("Hello")
      yield* alice.ui.waitFor("Hi")
    }),
})
```

After:

```ts
import { Effect } from "effect"
import { Llm, OpenCodeDriver, llm, tui } from "opencode-drive"

export default OpenCodeDriver.use(
  {
    hosts: {
      alice: tui({ open: "manual", recording: true }),
      llm: llm(),
    },
  },
  ({ hosts, act }) =>
    Effect.gen(function* () {
      yield* act({ host: "env", op: "start", args: { host: "alice" } })
      yield* hosts.llm.queue(Llm.text("Hi"))
      yield* hosts.alice.submit("Hello")
      yield* hosts.alice.waitFor("Hi")
    }),
)
```

Recording annotations move to `hosts.<id>.recording.mark(label)` and `recording.finish()`. Replay files are content-addressed `replay-v1` documents (`replay.json`, `frames/`, `shots/`) ready for the replay tree viewer.
