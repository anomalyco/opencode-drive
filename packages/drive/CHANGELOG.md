# opencode-drive

## 3.1.0

### Minor Changes

- c6c07f6: Bundle video in replay archives and wire `gui()` to Rune's native video recording.
  
  - `--export replay` now implies video for every `tui()` and `gui()` host: finished MP4s are bundled into the `.replay.zip` under `videos/<hostId>.mp4` (STORED), listed in an optional `videos` array, and each video-backed observation carries `videoAtMs` (refreshed on `settled()`) instead of redundant `shots/*.png`.
  - `replay-v1` stays backwards-compatible: `videos`, `Video`, `Observation.videoAtMs`, and `ReplayArchive.readVideo` are additive and `screenshot` remains optional.
  - `--export replay` alone removes the temporary MP4/timeline after bundling and prints only `replay: <path>`; `--export video` records `tui()` and `gui()` hosts and prints `recording: <path>` per host.
  - `gui()` asks Rune to record natively: its launch manifest includes `recording: { video, fps: 30 }`, Drive offers the optional `ui.recording.finish` capability, and the finished recording is finished through `ui.recording.finish` returning Rune's already-encoded MP4 `{ path }`. Older Rune builds that do not advertise `ui.recording.finish` still connect and boot; replay falls back to `shots/*.png` observations for that host. `ImageUi.finishRecording()` returns Rune's encoded MP4 path. TUI exports keep half-second keyframes.

## 3.0.1

### Patch Changes

- 1e9b415: Fix `gui()` timing out at startup against Rune builds that show the unified model picker, whose trigger has no provider label.

## 3.0.0

### Major Changes

- eaa0503: OpenCode Drive v3 is script-only: `opencode-drive run <script> [--export <list>]`, `check <script>`, and `script init <file>` replace the live CLI, `defineScript`, and the legacy driver capabilities. Scripts declare Tear-style hosts up front and drive them through one raw `act({ host, op, args })` plus typed helpers and queries. Exports are CLI-only and off by default: pass `--export replay`, `--export video`, or `--export replay,video` (`--export none` exports nothing).
  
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

## 2.5.0

### Minor Changes

- Add `launch: "gui-rune"`: Drive drives the Rune desktop app headless as the image surface, with `ui.captureImage`. `ui` is now typed per protocol surface (#150).
  
  **Breaking type change:** TUI scripts that typed `ui` as `Ui` and call `capture()` must use `TerminalUi`, and `Frontend.CapturedFrame`, `Frontend.Color`, `Frontend.CapturedImage` and `Frontend.RecordingFinish` moved to `Terminal.*`. Runtime behavior is unchanged.

## 2.4.1

### Patch Changes

- becb4d1: Retry `ui.waitFor`, `ui.getElement`, and `ui.getNode` polling attempts whose reply never arrives, so one RPC that OpenCode drops cannot consume the whole wait.
- 5f64079: Recognize current OpenCode title requests so `llm.title` fires and title generation no longer consumes queued replies or fails settlement.

## 2.4.0

### Minor Changes

- e7e2e9b: Add `launch: "gui"` to drive OpenCode Desktop, from a `--dev` checkout or a packaged app, through a Playwright page passed to `run` as `gui`.

## 2.3.0

### Minor Changes

- da07122: Expose `environment` on drivers, prepared instances, and script contexts: the variables that point another process, such as `opencode run` or an SDK script, at the isolated OpenCode.
- fd77c4c: Add `project.name` to name the isolated project directory, expose it as `directory` on drivers and script contexts, and create artifacts under the real temp path so OpenCode shows the project as `~/<name>` instead of a truncated `/…/run-*/files` path on macOS.

## 2.2.0

### Minor Changes

- 6109ce4: Upgrade Effect to 4.0.1, `@opencode/client` to `0.0.0-dev-20807`, Bun to 1.4.2, and runtime/typecheck dependencies; resolve directory-index `effect/*` subpaths during script typechecking.

## 2.1.3

### Patch Changes

- 76bbdd8: Reject negative recording clip holds and keep annotated export dimensions aligned with the frame renderer.
- 6744327: Reject chord-shaped press keys, preserve nested script failures, support source-checkout runs, and composite terminal images into screenshots.
- bcce802: Reject artifact roots beneath ambient OpenCode configuration instead of silently contaminating isolated fixtures.
- b8dc1a4: Mark manual server-only scripts ready so named instances can be inspected and stopped while their run Effect remains active.

## 2.1.2

### Patch Changes

- d7af1c8: Refresh the OpenCode client protocol for the consolidated `/api/info` server discovery endpoint.

## 2.1.1

### Patch Changes

- 7817d0f: Move the pinned V2 SDK to `@opencode/client@0.0.0-dev-19699`. Current OpenCode V2 servers answer service discovery on `/api/status`; the previous `@opencode-ai/client` still probed `/api/health`, so Drive stopped a healthy script server with `OpenCode service registration was not found` before launching any TUI. Manual probes follow the same SDK: `server.status()` replaces `health.get()`, `session.form.*` replaces `form.*`, permission replies send `decision`, and plugin activation is polled through catalog reads.

## 2.1.0

### Minor Changes

- e0fb4c7: Add real terminal mouse move, button, and scroll control through `ui.mouse`, plus an opt-in animated pointer in recordings. Mouse controls and pointer recording negotiate capabilities with OpenCode; older endpoints remain usable for existing operations. Fix keypress placement after recording trims and simplify shared terminal-operation ownership without changing settlement behavior.

  Animate pointer travel with a critically damped Motion spring and a configurable, bounded arc while preserving exact recorded input positions and times.

  Refresh the native canvas and terminal replay dependencies, align repository and CI Bun versions, and document the distinction between the pinned V2 SDK and the separately installed OpenCode executable.

### Patch Changes

- Pin the V2 client and its matching protocol/schema packages to `0.0.0-dev-19066`, the published OpenCode build containing mouse control and pointer recording support.
- f6a3f55: Bump the pinned `@opencode-ai/client` to `0.0.0-dev-18911` so the generated SDK exposes `plugin.awaitActivation`, which scripts need before reading agents or models from a cold location on current V2 servers.

## 2.0.1

### Patch Changes

- Bump the pinned `@opencode-ai/client` to `0.0.0-dev-18862`. The previous client predated the nested `Plugin.Info` `state` and `source.target` fields, so `opencode.plugin.list` responses from current OpenCode V2 servers failed schema decoding with an empty-message `ClientError`, and scripts reading `plugin.state.status` failed `opencode-drive check`.
- Register Drive's controlled-tool plugin as a directory with an index entrypoint. Current OpenCode V2 resolves configured local plugins as directories and rejected the bare file, so `tools: [...]` never registered and `tools.control()` blocked indefinitely.
- 46601f2: Write `tuiConfig` to the isolated OpenCode V2 `cli.json` configuration file so terminal settings take effect. Merge `.opencode/cli.json` fixture values before declared options and setup mutations, without generating a legacy `tui.jsonc` file.
- 46601f2: Pin scripted TUIs to the script-owned server and retain its HTTP endpoint across restarts, preventing TUI reconnects from electing a competing managed service. Existing SDK clients also remain connected to the replacement server; network-chaos TUIs continue to use the proxy.
- 46601f2: Keep static tool requests cancellable after progress arrives so session interruption promptly notifies held calls and interrupts foreground callback handlers, while detached background shells continue running.

## 2.0.0

### Major Changes

- 04013ce: Update Drive to the current OpenCode V2 client (`0.0.0-dev-18535`) and its
  matching Effect V4 stack (`4.0.0-rc.112`). Effect is now an exact peer dependency
  so consumer programs and Drive share the same Effect types and runtime.
  The client, protocol, schema, platform, and test packages use the same
  coherent `rc.112` stack.

  Migrate schema-backed errors and RPC JSON codecs, and preserve optional CLI
  boolean flags with explicit false defaults. Static tool adapters now emit
  native V2 progress metadata, result metadata, and `Tool.Error` failures.

  Dynamic tool controls follow the current V2 protocol: change
  `invocation.progress({ structured: { phase: "searching" } })` to
  `invocation.progress({ phase: "searching" })`, and read the model call ID from
  `invocation.context.id` instead of `invocation.context.callID`.
  `finish({ structured, content })` and LLM queue/send/serve/title sequencing,
  cancellation, reconnection, supervision, and settlement retain their contracts.

### Minor Changes

- 6e16c14: Add an opt-in KeyCastr-style overlay for semantic key presses in screenshots and recording exports.
- b02239e: Add a controllable chaos network proxy between launched TUIs and the OpenCode server, plus configurable simulated-LLM timeouts.

  Enabling the new `network` option (on `defineScript`, driver options, and instance options) routes every launched TUI through a chaos TCP proxy: TUIs connect with an explicit `--server` pinned to the proxy and authenticate through the registered service password, so reconnects always cross the proxy, the TUI never elects a replacement server, and the drive control plane plus the driver's SDK client stay unaffected. Scripts and drivers control conditions through the new `network` capability: `set({ latencyMs, jitterMs, refuseNew, blackhole })` (replace-whole-state semantics), `clear()`, `killConnections()`, and `connections()`. The proxy resolves its upstream lazily from the service registration, so it follows server restarts that change ports.

  The new `llm` option (`requestTimeout`, `settlementTimeout`) surfaces the existing LLM controller timeouts for scenarios that intentionally hold responses open longer than the 30s defaults.

- 56c42f5: Annotated recording exports. `tui.recording.mark(label)` labels the current instant during a recorded run; marks become a burned-in footer in the exported video (segment label bottom-left, elapsed timecode and "drive" branding bottom-right). `exportRecording` gains `footer`, `annotations`, and `clips` options — clips trim, re-speed (`speed`), and freeze (`holdMs`) segments of the raw timeline, concatenated in order. `SampledFrame` now carries `sourceAtMs` (raw timeline time before trim/rebase) alongside the exported `atMs`.
- b7ddb73: Split wait deadlines from control-plane timeouts. `ui.waitFor`, `ui.getElement`, and `ui.getNode` now fail with the new catchable `UiWaitTimeoutError` when their deadline passes, so scripts can branch on "did X appear in time?" (for example with `Effect.catchTag("UiWaitTimeoutError", ...)`). `UiTimeoutError` is reserved for unanswered UI RPCs — an unresponsive control plane — and remains fatal to script runs even when caught.

### Patch Changes

- 97d65df: A served or queued LLM response whose backend detaches mid-stream (for example `server.kill()` while a reply is streaming) is now abandoned instead of recorded as a controller failure. Previously the interrupt-only cause poisoned the run with a phantom `LlmControllerError: All fibers interrupted without error`, making restart scenarios impossible to script.
- c591d43: Fix two controlled-tool transport defects: `/execute` requests are exempt from Bun's idle timeout (a silent controlled tool no longer has its transport killed at the 255s ceiling), and plugin tool results no longer carry an `output` value, which opencode's tool runtime rejects for tools that declare no output schema.

## 1.4.5

### Patch Changes

- 74caec8: Resolve screenshot output directories directly from the active instance registry while retaining compatibility with already-running older instances.

## 1.4.4

### Patch Changes

- 30cbc47: Render screenshots locally from captured terminal frames instead of requiring OpenCode to own PNG rendering.
- 3d451b5: Deliver named arrows and modified special keys through terminal escape sequences,
  and reject unsupported UI command parameters instead of silently dropping them.
- 72cc762: Support current OpenCode V2 development checkouts and reject checkouts without simulation support.

## 1.4.3

### Patch Changes

- 99561ad: Restore controlled tools against the current V2 plugin API and add typed runtime control for write calls.

## 1.4.2

### Patch Changes

- b524213: Render light box-drawing borders as continuous geometric primitives.
- a24a09d: Defer recording font initialization so source-checkout scripts can start without loading a duplicate renderer.

## 1.4.1

### Patch Changes

- 6a8d52b: Prevent concurrent detached launchers from stealing prepared instance ownership and spawning competing daemon processes.
- d71356f: Restore compatibility with current OpenCode V2 checkouts and packed Drive installations. Drive now uses V2's built-in simulation transport and provider shape, isolates scripted service ports and command forms, and compiles standalone scripts against the launching Drive toolchain without package installation or source-directory links.

## 1.4.0

### Minor Changes

- c20d147: Control arbitrary provider-backed tool lifecycles with dynamic registration, structured progress, success, failure, cancellation, and reconnect-safe replay.

## 1.3.0

### Minor Changes

- 7caebeb: Expose semantic UI snapshots, exact semantic node polling, and safe semantic-node clicks for compatible OpenCode endpoints.

## 1.2.0

### Minor Changes

- 4e0c002: Write screenshots and recordings beneath run- and restart-scoped media directories so named outputs cannot overwrite earlier runs.

## 1.1.0

### Minor Changes

- fad9f96: Allow scripts and library drivers to intercept declared tools and control concurrent invocations by call ID at runtime.

### Patch Changes

- 63d3464: Keep service and progress output out of visible TUI sessions and avoid reinstalling the OpenTUI preload package for development checkouts.
- fd45cfe: Allow Drive runs to select a durable OpenCode database with the Effect-configured `OPENCODE_DRIVE_DB` setting while retaining `:memory:` as the default.
- e66adc1: Preserve recorded frame timing during MP4 encoding and reduce work for dense or unchanged terminal output.
- e7dff5f: Render diagonal quadrant block glyphs as exact terminal cell geometry in screenshots, recordings, and catalog frames.
- 63d3464: Export recordings at 60 FPS by default and preserve the requested frame rate in generated MP4 files.

## 1.0.0

### Major Changes

- 1009394: Remove the Promise-based simulation clients. `SimulationClient`, `BackendSimulationClient`, `connectSimulation`, and `connectBackendSimulation` are gone, along with the `opencode-drive/experimental` entry point. The `opencode-drive/client` entry now exports only the canonical protocol schemas and default ports; the public API is Effect-only, as documented. The CLI drives instances through the Effect `SimulationConnector` directly.

### Minor Changes

- 9deab8d: Add the browser-safe `opencode-drive/frame` entry point: canonical cell geometry, OpenTUI text-attribute bits, the geometric block/bar glyph table, and baseline placement shared by the Drive PNG renderer and downstream canvas renderers. The PNG renderer now also draws the `┃` and `╹` structural bars geometrically instead of with fonts.

### Patch Changes

- 8481090: Settle simulated LLM responses cleanly when OpenCode terminates an invocation during interruption. Drive now uses the negotiated `llm.pending` capability to distinguish external termination from genuine response write failures.

## 0.6.0

### Minor Changes

- 58c4801: Return simulated background shells immediately, continue their handlers asynchronously, notify the session when they finish, and cancel them when Drive shuts down.
- b5e8dfe: Make the script API Effect-only. Script setup and run callbacks, UI, LLM, filesystem, server, and TUI operations now return Effects; LLM serve handlers return Streams; and script cancellation uses Effect interruption without a Promise compatibility shim.
- 775f799: Remove the tool handler `AbortSignal`. Foreground session interruption, transport disconnects, and Drive shutdown now surface uniformly as Effect interruption, and controller shutdown awaits handler finalizers. Detached background shell handlers remain active after launch and are interrupted during Drive shutdown.
- 8e51796: Add deterministic shell, web fetch, and web search handlers with progress, success, failure, and interruption simulation.
- 905f846: Add `opencode-drive script init` for generating an Effect-native starter script and show focused migration guidance when `check` finds Promise-style script callbacks.
- d1bba54: Add first-class tool call input streaming through `Llm.toolCall` stream options.
- 72f7aff: Expose the authenticated generated OpenCode SDK as `opencode` to drivers and scripts.
- 37b4cd1: Give capabilities precise typed errors, validate UI predicates in canonical `ui.waitFor`, expose concrete failures through `Errors`, and keep pure response constructors exclusively under `Llm`.
- 13ec474: Unify the Effect driver and `defineScript` around one canonical programmatic model. Both expose the generated SDK as `opencode`, the primary frontend as `tui`, additional frontends through `tuis`, and the primary UI as `ui`. Every `Tui` has the same `{ ui, close, recording }` shape and `{ recording, viewport }` options. Project setup now uses the shared `Project`, `Setup`, `SetupContext`, and `ProjectFileSystem` types. Remove duplicate script UI types, flattened frontend handles, partial settlement controls, root-level raw simulation exports, convenience CLI aliases, and the `wait` helper.

### Patch Changes

- c8f5b51: Attach one best-effort normalized terminal frame to UI polling timeout errors without retaining screenshot artifacts.
- c8f5b51: Render OpenCode's full UI symbol set with deterministic bundled fallback fonts instead of platform fonts or hand-drawn symbol exceptions.
- c8f5b51: Preserve the managed driver's `Scope.Scope` requirement when consumed from TypeScript workspace applications.
- 40d2241: Render the background completion arrow correctly in exported recordings.
- 11cbbfd: Preserve the canonical OpenCode UI command shapes for optional named screenshots and key presses.
