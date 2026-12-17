---
"opencode-drive": major
---

OpenCode Drive v3 is script-only: `opencode-drive run <script> [--export <list>]`, `check <script>`, and `script init <file>` replace the live CLI, `defineScript`, and the legacy driver capabilities. Scripts declare Tear-style hosts up front and drive them through one raw `act({ host, op, args })` plus typed helpers and queries. Exports are CLI-only and off by default: pass `--export replay`, `--export video`, or `--export replay,video` (`--export none` exports nothing).

### Highlights

- **Script-only CLI**: `opencode-drive run script.ts [--export replay|video|replay,video|none]`, `opencode-drive check script.ts`, and `opencode-drive script init file.ts`. `--export` is `run`'s only flag; unknown values fail with a clear error. No flag exports nothing: no replay archive and no MP4s. `--dev`, `--gui`, `--command.*`, and all live-instance commands and recording flags are removed. The OpenCode checkout or command is configured in the script with `opencode: { dev }` or `opencode: { command }` (plus optional `env` and `compatibility`; without either target Drive runs `opencode2`); the Rune app is configured on `gui({ binary | checkout })`.
- **Graceful interruption and crash diagnostics**: `opencode-drive run` handles `SIGINT`/`SIGTERM` by interrupting the Effect program, running all scoped finalizers, forwarding `SIGTERM` to the runner with a grace window before force-kill, stopping OpenCode servers, TUIs and Rune process groups, and removing temp directories. Unexpected server, TUI and gui()/Rune exit errors include the tail of the child's stderr log before artifacts are removed; Rune crashes report `Rune desktop "<host>"` (operation `gui.exit`) rather than `OpenCode TUI`.
- **Hosts and `act`**: `OpenCodeDriver.use({ hosts }, program)` requires a `hosts` record (`env` and `server` are reserved ids). Built-in hosts are `tui()`, `gui()` (Rune desktop), `llm()`, and `tool()`. `ctx.hosts.<id>` exposes typed action helpers and queries; successful waits and screenshots settle replay steps and are not actions. Every action is a raw typed `act({ host, op, args })`: foreground acts run one at a time, preserve host error tags alongside `HostError`, and numeric `focus`/`click` targets resolve with one `state()` read (no polling). `OpenCodeDriver.make(options)` returns context plus `settle()`; `OpenCodeDriver.useReport(options, program)` returns `{ value, report }`.
- **Environment lifecycle and network chaos**: `env` is a reserved host with `start`, `stop`, `restart`, `network`, `cut`, and `heal` ops. `start` opens a manual client host (`tui` or `gui` with `open: "manual"`) or `"server"`; `stop` closes an open client host or `"server"`; `restart` restarts `"server"`; a stopped client host can be started again. The server starts automatically before the program, and separate `stop`/`start` acts allow driving TUIs during a server outage. `network` requires `network: true` and sets latency, jitter, blackhole, or new-connection refusal; `cut` drops open connections and returns the count; `heal` clears conditions. `ctx.network.connections()` reports live proxied connections.
- **LLM host**: `llm(options?)` accepts `requestTimeout` and `settlementTimeout` (30s each by default) and exposes `queue`, `send`, `serve`, `title`, `calls`, `take(call?)`, and `respond(call, outputs)`. Normal requests get call ids `llm#1`, `llm#2`, ... on arrival; title requests are recorded as `title` events. Answers stream on background fibers outside the foreground act lock and settle as `respond` steps with actual outputs and status `completed`, `interrupted`, or `abandoned`. Settlement fails on any unanswered normal request in every mode, including when no `llm()` host is declared (an internal controller still attaches).
- **Tool hosts**: static `tool("shell" | "webfetch" | "websearch" | "write", { handle? })` and dynamic `tool(spec, { handle? })` hosts replace v2 tools. `hosts.<id>` exposes `calls()`, `take(callId?)` returning `{ id, input, awaitCancelled }`, and `progress`/`succeed`/`fail` act helpers; callback `handle` results are recorded as background `progress`/`succeed`/`fail` steps, dynamic `succeed` maps to `finish`, and settlement fails on unsettled static tool calls (detached background shells are exempt). Static tool hosts append Drive's tool plugin after `setup` runs.
- **GUI host**: `gui()` is the Rune desktop over the image surface (`captureImage`); the Electron/Playwright desktop is removed. Options are `binary`, `checkout`, `viewport` (default 1280×800), `scale` (default 2), `theme` (`"dark" | "light"`, default dark), `env`, `timeout` (default 2 minutes for a binary, 15 minutes for a checkout build), and `open`. Each `gui()` host gets its own UI endpoint, manifest, logs, and `RUNE_DIRS_ROOT`; endpoint compatibility is reported and an unexpected exit fails the run. `focus` accepts numeric or `Element` targets and `click` accepts numeric, `Element`, or `SemanticNode` targets, like `tui()`.
- **CLI-only exports**: `run --export video` records every TUI host that can record (`gui()`/Rune hosts do not record) and exports one MP4 per host as `recording-<hostId>.mp4` (`-2`, `-3`, … when the same host records again, for example after `env` stop/start); `--export replay` writes one `replay-<runId>.replay.zip` archive in `<media>/` containing `replay.json` plus content-addressed `frames/` and `shots/`. Scripts have no export option: `tui()` and `gui()` take no `recording` option and the driver takes no `replay` option. `tui({ keypressOverlay })` renders recent semantic inputs as pills in screenshots and exported videos; `pointerOverlay` styles exported videos and is ignored when video is not exported. `hosts.<id>.recording` is always available and exposes only `mark(label)`; without video `mark` is a no-op. Scripts cannot pass runner options to `OpenCodeDriver.use`; exports come only from the runner. `RunReport.recordings` retains recordings from hosts stopped mid-run; `RunReport.replay` holds the `.replay.zip` path when replay was exported. `run` prints exactly one line per written export to stdout and nothing else on stdout: `replay: <absolute path to .replay.zip>` and `recording: <absolute path to .mp4>` per encoded MP4, even when settlement or startup fails after the file was written. Effect logs, script output, child processes, and errors go to stderr; programmatic `OpenCodeDriver.make`/`useReport` print no export lines. Programmatic `OpenCodeDriver.make`/`useReport` take `export` (default none); a custom `recorder` still overrides the replay recorder.

### Replay-v1

With `--export replay` (or `--export replay,video`), each run writes one `<media>/replay-<runId>.replay.zip` archive atomically at finalize, streaming staged entries into the zip one at a time from a per-store namespaced staging folder that is removed afterwards, where `<media>` defaults to `<system tmp>/opencode-drive/output/<run-id>`. Set `OPENCODE_DRIVE_MEDIA_DIR` to choose the media root. A zip central directory lets a viewer read `replay.json` and individual screenshots without extracting everything, works in browsers, and PNGs are already compressed: the reader inflates only `replay.json` eagerly, returns stored screenshots as zero-copy views, and inflates frames on demand; PNGs (and other binary entries) use STORE and JSON (`replay.json`, `frames/*.json`) is DEFLATE-compressed. Paths inside stay exactly as before, so `replay-v1` is unchanged apart from the container.

```
<media>/replay-<runId>.replay.zip
  replay.json            # DEFLATE
  frames/<sha256>.json   # DEFLATE
  shots/<sha256>.<ext>   # PNG, STORE
```

- **Format**: `replay-v1` documents have `format`, `id`, `source`, `hosts` (id, kind, optional process/surface/key/meta), `boot`, `steps`, and `outcome`. `source` includes `script` (the resolved script path) for `opencode-drive run`. When replay is exported, `tuiConfig.animations` defaults to `false` unless the script sets it explicitly. Each step action is `{ host, op, args }` (or a `{ round: [...] }` for concurrent actions) with monotonic `tStartNs`/`tEndNs` since run start. Manual hosts appear from their `env` `start` onward and remain listed after `stop`.
- **Boot and observations**: boot is captured after auto hosts start with `settled: true`. Terminal hosts record `frame`, `screenHash`, and a rendered `screenshot` PNG at boot; image hosts record `screenshot`, `screenHash`, and `snapshot` when available. After every step, every live surface host is observed (`settled: false`); terminal frames and PNG renders are content-addressed, and a step's final PNG is rendered when the next step starts or at finalize.
- **Foreground steps**: each foreground `act` reserves its step slot in start order before applying the action, then records observations, failures, events, and end time after it finishes. Numeric `focus`/`click` targets keep the numeric index and add a resolved `{ id, role?, label? }` element identity. Acts that fail keep their tagged error in `failures`; a caught failure can still end in a passing run.
- **Background steps**: LLM `respond` and tool `handle` `progress`/`succeed`/`fail` reserve steps when work starts and complete them with final args, status/meta (LLM `respond` includes `meta.requestId`), observations, and end time. A step that is settled by a wait while in flight is re-observed with its final settled observation when it completes, unless a later wait has already settled it.
- **Settling rules**: `waitFor`, `getElement`, `getNode`, and `screenshot` capture their cutoff when the query begins. On success they mark the eligible step `settled: true`, append the description to that step's `meta.waits`, and refresh observations for all live surface hosts. Foreground steps started after the wait began are never settled by that wait. The wait prefers the newest unsettled completed step, then the newest unsettled in-flight step, then re-settles the latest step in scope only when no unsettled step remains. Observations merge per host, so a transient capture failure keeps that host's previous observation. Waits before the first step record `boot.meta.waits`.
- **Outcome**: `outcome.status` is `pass` or `fail`, with `failure` and `failedStep` when an uncaught failure is attributed to a recorded step. Replays are still finalized with `fail` on startup failure after the recorder is created and from the scope finalizer used by `OpenCodeDriver.make`.
- **Screen-hash masking**: terminal `screenHash` is `sha256:` over normalized styled spans (text, RGB foreground/background, attributes), with trailing blank cells trimmed. Volatile text is masked before hashing: spinner glyphs (`⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏▪▫⋯`), the 8-cell activity block bar (style-neutral, only before `esc interrupt`), composer `Ask anything…` / `Run a command…` suggestion placeholders (complete quoted suggestions mask across styled spans; truncated hints stay bounded to the starting style), the devtools `Server ○/⦿/● UI` status (style-neutral), spinner-prefixed startup overlay lines, ISO timestamps, compound and simple durations, clock times, and ids (`ses_`, `msg_`, `call_`, `prt_`, `per_`, `inv_\d+`, `tool_\d+`). Image hosts hash the PNG bytes.
- **Viewing and using replays**: read the `.replay.zip` path from `RunReport.replay` with `OpenCodeDriver.useReport` or after `driver.settle()`, then call `readReplay`/`readReplaySync` from `opencode-drive/replay/node` with that path (or the zip bytes); it returns the decoded `replay` plus `files`, `read(path)`, `readText(path)`, `readFrame(path)`, and `readShot(path)`. `opencode-drive/replay` is browser-safe and exports the schemas/types (including `TerminalFrame` for `opencode-terminal-frame-v1`), `decodeReplay`/`decodeReplaySync`, `encodeReplay`, `encodeReplayArchive`, `readReplay(bytes)`/`readReplaySync(bytes)`, `screenHash`, `imageHash`, and `maskScreenText`, with `Source.tool` an open string for non-Drive producers; `readFrame` reads only `frames/` entries and validates the schema. `opencode-drive/replay/node` holds the Node-only path reader, `ReplayStore`, and `ReplayRecorder`. A replay-tree viewer is a separate consumer that reads replay archives and keys a tree by host signature, semantic action (LLM streaming pacing dropped), and keyed host state hashes, with same-action/different-screen steps becoming divergent siblings; Drive writes the format and does not ship a viewer command.

### Migration notes

- **The server auto-starts.** `OpenCodeDriver.use` (and `make`) launches `"server"` before entering the program, unlike v2 `launch: "manual"`, where scripts called `server.launch()` themselves. Drop that initial launch; use `act({ host: "env", op: "stop", args: { host: "server" } })` to kill the server and `start`/`restart` to relaunch it.
- **Ambient launch environment variables are ignored.** `OPENCODE_DRIVE_DEV`, `OPENCODE_DRIVE_DEV_FORCE`, `OPENCODE_DRIVE_GUI`, `OPENCODE_DRIVE_GUI_FORCE`, and `OPENCODE_DRIVE_RUNE` no longer select targets. Configure the OpenCode checkout with `opencode: { dev }` or `opencode: { command }` on `OpenCodeDriver.use`, and the Rune app with `gui({ binary | checkout })`. `OPENCODE_DRIVE_MEDIA_DIR` and `OPENCODE_DRIVE_DB` still configure the media root and file-backed database.
- **`gui()` supports Rune display options and matches `tui()` targets.** `scale` and `theme` are accepted and recorded in host metadata, and `focus` accepts numeric or `Element` targets while `click` also accepts `SemanticNode` targets, with one `state()` read for numeric targets.
- **Exports are CLI-only and off by default.** Pass `--export replay`, `--export video`, or `--export replay,video` to `opencode-drive run`; there is no script option or environment variable for exports. Remove `replay: false` and per-host `recording: true` options.

### Migration guide

| v2 | v3 |
| --- | --- |
| `defineScript({ project, config, tuiConfig, setup, run })` | `OpenCodeDriver.use({ project, config, tuiConfig, setup, opencode, hosts }, program)` |
| `ui`, `tui`, `tuis` (primary UI and extra TUI launches) | `tui(...)` hosts; e.g. `hosts: { alice: tui(), bob: tui({ open: "manual" }) }` |
| `llm` capability and `llm: LlmController.Options` | `llm(options?)` host declared in `hosts` (e.g. `hosts.llm.queue(...)`); `options.llm` still supplies LLM timeouts and host `llm(options?)` overrides them |
| `tools: [...]`, `tools.control/attach/take`, callback `tools(registry)` | `tool("shell" \| "webfetch" \| "websearch" \| "write" \| spec, { handle? })` hosts |
| `launch: "gui-rune"` with `rune: { ... }` | `gui({ binary \| checkout, viewport, scale, theme, env, timeout, open })` host |
| `launch: "gui"` (Electron + Playwright `Page`) | Removed; `gui()` is the Rune desktop over the image surface |
| `launch: "manual"` and server/TUI methods | `open: "manual"` on client hosts, `act({ host: "env", op: "start" \| "stop", args: { host } })` |
| `server.launch()` / `server.kill()` | `act({ host: "env", op: "start" \| "stop", args: { host: "server" } })`; `restart` restarts the server |
| `network.set(...)`, `network.killConnections()`, `network.clear()`, `network.connections()` | `act({ host: "env", op: "network", args })`, `act({ host: "env", op: "cut" })`, `act({ host: "env", op: "heal" })`, `ctx.network.connections()` |
| `tui: { recording: true }` / `tuis.launch(name, { recording: true })` | Removed; pass `--export video` to `opencode-drive run` to record every TUI host. `hosts.<id>.recording` is always available (`mark` is a no-op without video) |
| `opencode-drive start --dev <path> --script <file>` | `OpenCodeDriver.use({ opencode: { dev: "<path>" }, hosts }, program)` then `opencode-drive run <file> [--export replay,video]` |
| `--dev`, `--gui`, `--command.*` CLI flags and target-selection `OPENCODE_DRIVE_*` variables (`OPENCODE_DRIVE_DEV`, `OPENCODE_DRIVE_GUI`, `OPENCODE_DRIVE_RUNE`, and their `_FORCE` forms) | Script `opencode: { dev \| command }` and `gui({ binary \| checkout })`; the CLI takes only commands and paths |
| Live CLI: `start`, `send --command.ui.*`, `stop`, `list`, `dir`, `init`, `restart`, `prune`, `--record`, `--visible` | Removed. Write a script and run it with `opencode-drive run [--export ...]`; use `RunReport` for artifacts, recordings, and replay paths |
| `opencode-drive/script` export | Removed; `OpenCodeDriver` plus host builders are the public API |
| `opencode.visible` | Removed |

#### Example

Before (v2, removed):

```diff
- import { Effect } from "effect"
- import { defineScript, Llm } from "opencode-drive"
-
- export default defineScript({
-   launch: "manual",
-   run: ({ server, tuis, llm }) =>
-     Effect.gen(function* () {
-       yield* server.launch()
-       yield* llm.queue(Llm.text("Hi"))
-       const alice = yield* tuis.launch("alice", { recording: true })
-       yield* alice.ui.submit("Hello")
-       yield* alice.ui.waitFor("Hi")
-     }),
- })
```

After:

```ts
import { Effect } from "effect"
import { Llm, OpenCodeDriver, llm, tui } from "opencode-drive"

export default OpenCodeDriver.use(
  {
    hosts: {
      alice: tui({ open: "manual" }),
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

Recording annotations move to `hosts.<id>.recording.mark(label)`; run the script with `--export video` to record every TUI host. Replay output is one `replay-<runId>.replay.zip` archive holding a `replay-v1` document (`replay.json`) with content-addressed `frames/` and `shots/`, ready for the replay tree viewer, written when `--export replay` is passed.
