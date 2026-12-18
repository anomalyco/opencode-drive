---
name: opencode-drive
description: Use when an agent needs to drive OpenCode with a script (hosts, act, simulated LLM and tools, recordings, replay-v1)
---

# OpenCode Drive

Use `opencode-drive` to launch an isolated OpenCode instance and control its
terminal TUI or the Rune desktop, its simulated LLM, and its simulated tools.

Drive v3 is **script-only**. Write one default-exported
`OpenCodeDriver.use({ hosts }, program)` Effect, run it with
`opencode-drive run ./drive.ts`, and read evidence from `RunReport`. There is
no live CLI, no `--dev`/`--gui` flag, and no `defineScript`. Hosts are declared
up front; every action goes through `act({ host, op, args })`; typed helpers on
`hosts.<id>` call `act`, while queries read state. Exports are CLI-only and off
by default: `--export replay`, `--export video`, or `--export replay,video`
(`none` means nothing); no flag writes no replay archive and no MP4s.
`--export replay` implies video: every `tui()` and `gui()` host records an
MP4 bundled under `videos/<hostId>.mp4` in the replay zip, and only the
`replay:` line is printed.

## Scripts

Write `drive.ts` as a default-exported, fully provided Effect and run it:

```ts
import { Effect } from "effect"
import { Llm, OpenCodeDriver, llm, tui } from "opencode-drive"

export default OpenCodeDriver.use(
  {
    project: {
      git: true,
      files: { "src/value.ts": "export const value = 1\n" },
    },
    hosts: {
      alice: tui({ viewport: { cols: 118, rows: 34 } }),
      llm: llm(),
    },
  },
  ({ act, hosts }) =>
    Effect.gen(function* () {
      yield* hosts.llm.queue(Llm.text("The value is 1."))
      yield* hosts.alice.submit("Read src/value.ts")
      yield* hosts.alice.waitFor("The value is 1.")
      yield* hosts.alice.screenshot("result")
    }),
)
```

```bash
opencode-drive run ./drive.ts
opencode-drive run ./drive.ts --export replay,video
opencode-drive check ./drive.ts
opencode-drive script init ./drive.ts
```

`run` type-checks the module contract (default export must be a fully provided
Effect), bundles local imports, and runs in an isolated Bun process. It accepts
exactly one path and its only flag is `--export <list>` (`replay`, `video`,
`replay,video` comma-separated in any order, or `none`; unknown values fail
clearly): no `--command.*`, no `--dev`/`--gui`, no arguments after `--`. No
flag exports nothing; there is no export environment variable. When the run
finishes, `run` prints exactly one line per written export on stdout and
nothing else on stdout: `replay: <absolute path to .replay.zip>` and one
`recording: <absolute path to .mp4>` per standalone encoded MP4, even when
settlement or startup fails after the file was written. `--export replay`
alone prints only `replay:` (temporary MP4s are deleted after bundling and
`RunReport.recordings` is empty); `--export replay,video` prints both and
keeps the MP4s. Effect logs, script output, child processes, and errors go to
stderr; programmatic `make`/`useReport` print no export lines. The same paths
are on `RunReport.replay` and `RunReport.recordings`. `SIGINT` and `SIGTERM` interrupt the run, run Effect
finalizers to stop spawned OpenCode, TUI and Rune processes, and remove temp
directories; unexpected server, TUI and Rune exit errors include the child's
stderr tail. `check` type-checks without running and appends focused
migration hints when it finds Promise-style script callbacks. `script init`
creates a starter and refuses to overwrite an existing file.

Select the OpenCode target in the script, not on the command line:

```ts
opencode: { dev: "/path/to/opencode" }   // V2 development checkout
opencode: { command: ["opencode2"] }     // explicit executable
opencode: { env: { EXTRA: "1" } }        // extra child environment
opencode: { compatibility: "required" }  // or default "preferred"
```

Without `dev` or `command`, Drive runs `opencode2` from `PATH`.

### Hosts and act

Declare hosts in `OpenCodeDriver.use({ hosts }, program)`. Host ids are 1–64
characters: they start with a letter or number and may contain letters, numbers,
dots, underscores, or dashes; `"env"` and `"server"` are reserved. Only one
`llm()` host may be declared.

```ts
import { Effect } from "effect"
import { Llm, OpenCodeDriver, llm, tui } from "opencode-drive"

export default OpenCodeDriver.use(
  {
    hosts: {
      alice: tui({ viewport: { cols: 100, rows: 30 } }), // auto: opened at start
      bob: tui({ open: "manual" }),                       // opened by an env act
      llm: llm(),
    },
  },
  ({ act, hosts }) =>
    Effect.gen(function* () {
      yield* hosts.llm.queue(Llm.text("The value is 1."))
      yield* hosts.alice.submit("Read src/value.ts")                  // helper -> act
      yield* hosts.alice.waitFor("The value is 1.")                   // query
      yield* act({ host: "env", op: "start", args: { host: "bob" } })
      yield* act({ host: "bob", op: "submit", args: { text: "Hello" } })
      yield* act({ host: "bob", op: "press", args: { key: "escape" } })
    }),
)
```

Host kinds:

- **`tui(options?)`** — terminal surface. Options: `viewport { cols, rows }`,
  `keypressOverlay`, `pointerOverlay`, `open: "auto" | "manual"` (no
  `recording` option). Helpers: `submit`, `type`, `press`, `enter`, `arrow`,
  `focus`, `click`, `mouse`, `resize`. Queries: `waitFor`, `getElement`,
  `getNode`, `state`, `snapshot`, `matches`, `capture`, `screenshot`, and
  the always-present `recording` (`mark` is a no-op without video).
- **`gui(options?)`** — Rune desktop, image surface. Options: `binary` or
  `checkout` (one required at runtime), `viewport { width, height }` in points
  (default 1280×800), `scale` (device pixels per point, default 2), `theme`
  (`"dark"`|`"light"`, default `"dark"`), `env`, `timeout`, `open`. Same
  actions: numeric `focus`/`click` resolve once against `state()`, and
  `click` also accepts `Element`/`SemanticNode` targets (`focus` accepts
  `Element`). Queries are the same minus `capture`, plus `captureImage()`.
  When video is exported, Rune records natively (manifest
  `recording: { video, fps: 30 }`, finish through `ui.recording.finish`);
  older Rune builds without that capability still boot and replay falls back to
  `shots/*.png` observations.
- **`llm(options?)`** — simulated model service. Queries: `queue`, `send`,
  `serve`, `title`, `calls`, `take`; op `respond` (helper `respond`).
  Options `requestTimeout`, `settlementTimeout`.
- **`tool(nameOrSpec, { handle? })`** — static `shell` / `webfetch` /
  `websearch` / `write` or a dynamic tool spec. Ops `progress`, `succeed`,
  `fail`; helpers of the same name; queries `calls`, `take`.

`act` is the raw dispatcher: `act({ host, op, args })`. Ops without arguments
(`enter`, `cut`, `heal`) omit `args`. Types follow the declared hosts. It has
no implicit waiting: numeric `click`/`focus` resolve once against `state()`
and fail `UiWaitTimeoutError` if missing; waiting is queried with `waitFor`,
`getElement`, or `getNode`. Foreground acts are serialized; LLM answers and
tool handle callbacks are background work outside that lock. Errors keep their
tags — for example `UiPressError`, `UiCapabilityError`, `UiWaitTimeoutError`,
`ToolControlError`, `LlmCallError`, `LlmModeError` — plus `HostError` for
unopened/unknown hosts. `open` everything auto or through `env`; acts/queries
on a closed host fail `HostError { reason: "not-open" }`. A stopped manual host
can be relaunched; auto hosts cannot be started by `env`, and `llm()`/`tool()`
hosts have no lifecycle.

### Environment and network

`env` is reserved and built in:

```ts
yield* act({ host: "env", op: "start", args: { host: "bob" } })   // manual tui/gui or "server"
yield* act({ host: "env", op: "stop", args: { host: "bob" } })    // open client or "server"
yield* act({ host: "env", op: "restart", args: { host: "server" } })
yield* act({ host: "env", op: "network", args: { latencyMs: 400, jitterMs: 200 } })
const dropped = yield* act({ host: "env", op: "cut" })            // drops connections, returns count
yield* act({ host: "env", op: "heal" })                           // clears conditions; buffered bytes flush
```

Set `network: true` in the options to enable chaos ops and `network` on the
context (`connections()`). Every launched TUI and `gui()` host is pinned
through the chaos TCP proxy; the Drive control plane and `opencode` SDK stay
direct, so only frontend HTTP/SSE traffic degrades. `network` conditions are
`{ latencyMs?, jitterMs?, blackhole?, refuseNew? }` and replace the whole
state (omitted fields reset). Without `network: true`, chaos ops fail with
`OpenCodeDriverError`.

A quiet blackhole does not raise the TUI's reconnect overlay; that needs
`cut` (dropped connection) while traffic is pending. `env` `stop` on
`"server"` lets you screenshot/drive TUIs in their outage state; `start`
re-attaches the server and LLM stub. Stopping the server mid-stream abandons the
in-flight answer (recorded status `abandoned`, not a failure). Use
`OPENCODE_DRIVE_DB=restart.sqlite` so generations share a database (relative
paths resolve under the isolated run's OpenCode data directory; the default is
`:memory:`).

```ts
import { Effect } from "effect"
import { Llm, OpenCodeDriver, llm, tui } from "opencode-drive"

export default OpenCodeDriver.use(
  {
    network: true,
    hosts: { alice: tui(), llm: llm() },
  },
  ({ act, hosts, network }) =>
    Effect.gen(function* () {
      yield* hosts.llm.queue(Llm.text("Recovered."))
      yield* act({ host: "env", op: "network", args: { blackhole: true } })
      yield* act({ host: "env", op: "cut" })
      yield* act({ host: "env", op: "heal" })
      yield* hosts.alice.submit("How slow is this?")
      yield* hosts.alice.waitFor("Recovered.")
      yield* Effect.log(`${yield* network.connections()} live connections`)
    }),
)
```

## Deterministic Project DSL

Declare the project, semantic OpenCode config, and V2 CLI config in the options:

```ts
import { Effect } from "effect"
import { OpenCodeDriver, tui } from "opencode-drive"

export default OpenCodeDriver.use(
  {
    project: {
      git: true,
      files: { "README.md": "# Fixture\n" },
    },
    config: { autoupdate: false, username: "Drive" },
    tuiConfig: {
      theme: { name: "opencode", mode: "dark" },
      scroll: { speed: 1 },
    },
    setup: ({ fs, config, tuiConfig }) =>
      Effect.gen(function* () {
        yield* fs.writeFile("src/setup.ts", "export const ready = true\n")
        config.username = "Setup wins"
        tuiConfig.scroll = { speed: 2 }
      }),
    hosts: { home: tui() },
  },
  ({ hosts }) => hosts.home.screenshot("home"),
)
```

Order: project files are seeded (`project.name` defaults to `files`, shown as
`~/<name>`; read the path from `directory`); fixture `.opencode/opencode.jsonc`
and `.opencode/cli.json` are read; declared `config`/`tuiConfig` deep-merge
over them (arrays/scalars replace); host `prepare` hooks mutate the config;
`setup` runs; static `tool()` hosts append their plugin configuration to
`config.plugins` after `setup`; normalized JSON is written; with `project.git: true`
Drive creates and commits the baseline with fixed identity and timestamps.
`project.git: true` refuses existing Git metadata. `fs.writeFile` stays inside
the project and rejects absolute paths, `..`, symlinks, directories, and
`.git` writes. `tuiConfig` holds V2 CLI settings despite its name; do not write
legacy `tui.jsonc` or `cli.json` manually in `setup`.

To show a realistic model in screenshots/recordings, rename the `simulation`
provider and add a model under `config.providers.simulation.models`, then
select `config.model = "simulation/claude-opus-5-5"`. Drive's LLM controller
answers every model of that provider.

## Simulated LLM

`Llm` constructors are pure data; schedule responses on the `llm()` host:

```ts
yield* hosts.llm.queue(
  Llm.reasoning("Checking the fixture"),
  Llm.pause(20),
  Llm.text("The value is 1.", { delay: 2, chunkSize: 15 }),
)
```

- `hosts.llm.queue(...outputs)` declares the next response without waiting.
  One call is one response; a second call is the next request. Responses
  without a terminal output get `finish("stop")`.
- `hosts.llm.send(...outputs)` waits for the next request and completes it.
- `hosts.llm.serve(handler)` handles every request:
  `(request, index) => Stream<Llm.Output>`. It must be the only response mode.
- `hosts.llm.title(handler)` customizes session titles (default
  `"OpenCode Drive"`); titles are events, not steps, and do not consume the
  queue.
- Arrival call ids are `llm#1`, `llm#2`, …: `hosts.llm.calls()` lists pending
  calls, `hosts.llm.take(call?)` waits for the next or a named one, and raw
  `act({ host: "llm", op: "respond", args: { call, outputs } })` answers by id.
  Answers stream outside the foreground act lock and record one background
  `respond` step with actual outputs and status.
- Outputs: `text`, `reasoning`, `pause`, `toolCall({ index, id, name, input },
  options?)`, `raw`, `finish(reason?)`, `disconnect()`. `text`/`reasoning`
  default to 2 ms delay and chunk size 15; `toolCall` streams partial JSON only
  when given options.
- LLM request bodies carry the entire conversation. Route reply markers by
  which appears **last** in the serialized body (`lastIndexOf`), never by the
  first `includes` hit.
- Settlement fails on any unanswered normal request. A run without an `llm()`
  host still attaches an internal controller and fails settlement if a normal
  request arrives. Raise `llm: { settlementTimeout }` (or the host option) for
  long intentional hangs.

```ts
import { Stream } from "effect"
import { Llm } from "opencode-drive"

yield* hosts.llm.serve((_request, index) =>
  Stream.make(Llm.text(`Response ${index + 1}`)),
)
```

## Simulated Tools

Declare a `tool()` host per intercepted tool. Static names are `shell`,
`webfetch`, `websearch`, `write`. A dynamic tool takes a spec:

```ts
import { Effect } from "effect"
import { Llm, OpenCodeDriver, Tool, llm, tool, tui } from "opencode-drive"

export default OpenCodeDriver.use(
  {
    hosts: {
      alice: tui(),
      llm: llm(),
      shell: tool("shell", {
        handle: ({ input, progress }) =>
          Effect.gen(function* () {
            yield* progress(`Running ${input.command}\n`)
            if (input.command === "fail")
              return yield* new Tool.Failure({ message: "boom" })
            return { output: "handled\n", exit: 0 }
          }),
      }),
    },
  },
  ({ hosts }) =>
    Effect.gen(function* () {
      yield* hosts.llm.queue(
        Llm.toolCall({
          index: 0,
          id: "call_ok",
          name: "shell",
          input: { command: "ok" },
        }),
        Llm.finish("tool-calls"),
      )
      yield* hosts.llm.queue(Llm.text("Handled."))
      yield* hosts.alice.submit("Run it")
      yield* hosts.alice.waitFor("Handled.")
    }),
)
```

Without a `handle`, drive calls through the host:

```ts
import { Effect } from "effect"
import { Llm, OpenCodeDriver, llm, tool, tui } from "opencode-drive"

export default OpenCodeDriver.use(
  { hosts: { alice: tui(), llm: llm(), shell: tool("shell") } },
  ({ hosts }) =>
    Effect.gen(function* () {
      yield* hosts.llm.queue(
        Llm.toolCall({
          index: 0,
          id: "call_shell",
          name: "shell",
          input: { command: "compile" },
        }),
        Llm.finish("tool-calls"),
      )
      yield* hosts.llm.queue(Llm.text("Compiled."))
      yield* hosts.alice.submit("Compile")
      const call = yield* hosts.shell.take("call_shell")
      yield* hosts.shell.progress(call.id, `Running ${call.input.command}\n`)
      yield* hosts.shell.succeed(call.id, { output: "Controlled success\n", exit: 0 })
      yield* hosts.alice.waitFor("Compiled.")
    }),
)
```

- `calls()` lists pending `{ id, input }`; `take(call?)` claims the next or
  named call and returns `{ id, input, awaitCancelled() }`.
- `progress(call, value)` / `succeed(call, result)` / `fail(call, error)` (or
  raw acts `progress`/`succeed`/`fail` with `{ call, ... }`) settle a claimed
  call exactly once. `progress` replaces visible output; accumulate text when
  earlier lines should stay. Static results use canonical typed shapes (for
  example shell `{ output, exit }`); dynamic `value` is a `Tool.Progress`
  metadata record and dynamic `result` is `Tool.Output`
  (`{ structured, content }`), sent as provider `finish`.
- `awaitCancelled()` observes session interruption or transport disconnect;
  skip terminal settlement when it resolves. Handle callbacks are interrupted
  the same way. Detached background shell handlers continue after their launch
  response; they are interrupted at shutdown and do not fail settlement.
- Dynamic effective names (including flattened namespace) may not collide with
  static adapters. Only declared tools are intercepted; the rest keep real
  OpenCode implementations. Static progress accepts `string | Result`;
  dynamic progress takes the JSON metadata record directly.
- Handle callbacks record background `progress`/`succeed`/`fail` steps; raw
  acts/helpers are foreground steps. Settlement fails on unsettled foreground
  static tool calls and clears dynamic registrations.

Dynamic spec example:

```ts
{
  name: "lookup",
  description: "Look up a value",
  inputSchema: {
    type: "object",
    properties: { query: { type: "string" } },
    required: ["query"],
  },
  outputSchema: {
    type: "object",
    properties: { answer: { type: "number" } },
    required: ["answer"],
  },
  options: { codemode: false },
}
```

## Recording Annotations

Pass `--export video` (or `--export replay` / `--export replay,video`) to
`opencode-drive run` to record every `tui()` and `gui()` host that can record:
settlement finishes each recording and exports one MP4 per host as
`<media>/recording-<hostId>.mp4` (a second recording of the same host, e.g.
after an `env` stop/start, is `recording-<hostId>-2.mp4`). `run` prints
`recording: <absolute path>` on stdout for each standalone video.
`RunReport.recordings` lists every standalone exported video, including hosts
stopped mid-run. `--export replay` implies video but bundles the MP4 in the
archive and removes the temporary file. `gui()` hosts use Rune's native
recording: the launch manifest includes `recording: { video, fps: 30 }`, Drive
offers `ui.recording.finish` as an optional capability, and Rune returns the
already-encoded MP4 `{ path }`. If an older Rune build lacks
`ui.recording.finish`, `gui()` still boots and replay falls back to
`shots/*.png` observations for that host. Scripts have no `recording` option, no `replay: false`,
and no runner options on `OpenCodeDriver.use`; programmatic
`OpenCodeDriver.make`/`useReport` take `export` (default none).

```ts
hosts: {
  alice: tui({
    keypressOverlay: true,
    pointerOverlay: true,
    viewport: { cols: 118, rows: 34 },
  }),
}
```

`hosts.alice.recording` is always available and exposes only `mark`; without
video `mark` is a no-op. Label moments during the run; settlement exports the
MP4 with a burned-in footer (segment label bottom-left, elapsed timecode and
"drive" branding bottom-right):

```ts
yield* hosts.alice.recording.mark("typing a prompt — 600ms wire latency")
// ... drive the UI ...
yield* hosts.alice.recording.mark("") // clears the label
```

- `keypressOverlay: true` shows recent semantic `press`, `enter`, and `arrow`
  inputs as KeyCastr-style pills in screenshots and exported videos, including
  without video export. Batched `type` text is deliberately omitted.
- `pointerOverlay: true` (or `{ leadMs: 180, lingerMs: 700, motionMs: 500,
  curve: 0.06 }`) animates real mouse input with a critically damped Motion
  spring along a bounded arc (straight for `curve: 0` and held drags), arriving
  exactly at input time. When video is exported it requires an OpenCode build
  advertising `ui.recording.pointer`, never sends input or delays the script,
  and uses the
  `*.pointers.jsonl` sidecar (keep it with the timeline when copying). To
  exercise hover, send real intermediate `mouse` moves and use state-based
  waits. Clips crop the already-composited animation; holds freeze both terminal
  pixels and pointer. Visibility is bounded by retained recording time.
- `exportRecording(timeline, output, options)` from
  `opencode-drive/recording` accepts `annotations` (labelled raw-timeline
  instants), `clips` (`{ fromMs, toMs, speed?, holdMs?, label? }` trimmed,
  re-sped, frozen segments concatenated in order), `footer` (`false` suppresses;
  `{ brand }` overrides branding), and `pointerOverlay`. See
  `test/manual/tui-regressions/optimistic-create-demo.ts` for a complete
  before/after demo script.
- Captures use bundled Commit Mono v1.143 at 16px in a 10×20 cell grid;
  `OPENCODE_DRIVE_FONT` overrides the primary faces (comma-separated paths).

## Pull Request Before/After

For a visible OpenCode change, default to a matched A/B recording rather than
an after-only demo:

1. Write one deterministic Drive script and fixture. A temporary script is
   fine; do not fork separate before and after scripts.
2. Create immutable worktrees for the PR base and the change. Run the **same**
   script against each by setting its `opencode.dev` checkout path (for
   example read one variable in the script and run
   `OPENCODE_CHECKOUT=... opencode-drive run ./demo.ts`; that is script code,
   not a Drive flag). Keep viewport, project files, config, simulated LLM
   output, and interactions identical. Parameterize only the annotation label
   when needed.
3. Use state-based waits to reach the comparison checkpoint. After transient
   overlays settle, call `hosts.<tui>.recording.mark("BEFORE: …")` or
   `"AFTER: …"` and hold each stable state for the same duration.
4. Trim from the marked checkpoints and concatenate equal-length clips with a
   shared timeline using `exportRecording`'s `clips`. Default to side-by-side
   playback so reviewers compare both states simultaneously. Preserve
   dimensions and synchronize meaningful interactions; use a sequential hard
   cut only when side-by-side makes terminal text illegible.
5. Inspect a frame from each segment before upload. The demo is complete only
   when both labels are visible, the regression is obvious in the before
   segment, the fix is obvious in the after segment, and the PR caption states
   which revision each segment runs plus any simulated behavior.

## Replay And The Replay Tree

Pass `--export replay` (or `--export replay,video`) to write `replay-v1` as
one zip archive `<media>/replay-<runId>.replay.zip`. `--export replay` implies
video for every surface host (`tui()` and `gui()`): MP4s are bundled under
`videos/<hostId>.mp4` (STORE), listed in the replay `videos` array, and the
temporary MP4 is removed after bundling when `video` was not also requested
(then only `replay: <path>` is printed and `RunReport.recordings` is empty).
Inside the zip are `replay.json` (DEFLATE), content-addressed
`frames/<sha256>.json` (DEFLATE), `videos/<hostId>.mp4` (MP4, STORE), and
`shots/<sha256>.<ext>` (PNG, STORE) only for non-video hosts—video-backed hosts
skip redundant per-step `shots/*.png` and keep `frames/` + `screenHash` for
terminal hosts. Observations carry `videoAtMs` (relative to that host's video
start, clamped >= 0, refreshed on `settled()`); `videos` entries are
`{ host?, path, mime?, tStartNs?, durationMs?, meta? }`. The zip central
directory lets a viewer read `replay.json`, screenshots, and videos without
extracting everything, works in browsers, and binary entries are already
compressed; the archive is written atomically at settlement and the loose
staging folder is removed. Without `--export replay` no replay archive is
written; a custom `recorder` also overrides the default replay recorder.
`RunReport.replay` is the absolute path to the archive when the default
recorder ran, unset otherwise; `run` prints `replay: <absolute path>` to
stdout. Default media is `<system tmp>/opencode-drive/output/<run-id>`;
set `OPENCODE_DRIVE_MEDIA_DIR` for a stable root.

`replay.json` holds `source` (`script` is the resolved script path for
`opencode-drive run`), `hosts` (id, kind, surface, metadata such as viewport
and overlay flags), `boot` (observations after auto hosts open), `steps`, and
`outcome`. With replay exported, `tuiConfig.animations` defaults to `false`
unless the script sets it. Each step records one action `{ host, op, args }` (or
a background step; numeric `focus`/`click` targets include a resolved
`{ id, role?, label? }` element identity alongside the numeric index), the
`observe` map of every live surface host afterwards (terminal `frame` path
and `screenHash`; image `screenshot` and `screenHash`, plus `snapshot` when
available; video-backed hosts carry `videoAtMs` and no `screenshot`),
monotonic `tStartNs`/`tEndNs`, and `failures` or `events` when present.
Non-video terminal observations get a `screenshot` PNG rendered lazily once the
step's final observation is known, and terminal boot observations carry a
rendered `screenshot` PNG too.

Settling rules:

- Queries (`waitFor`, `getElement`, `getNode`, `screenshot`) capture their
  cutoff when the wait begins and, on success, mark the latest eligible step's
  observations `settled: true`, append the description to `meta.waits`, and
  refresh every live host. Foreground steps started after the wait began are
  not settled by it; waits before the first step go to `boot.meta.waits`.
  Repeated waits re-settle the latest step only when no unsettled step remains.
- LLM answers are background `respond` steps reserved at start and completed
  with actual outputs, `meta.status` (`completed`, `interrupted`,
  `abandoned`), and `meta.requestId`; tool handle callbacks reserve/complete background
  `progress`/`succeed`/`fail` steps, while raw tool acts are foreground steps.
- `env` `start`/`stop` steps add or remove manual client observations; stopped
  hosts' recordings are still exported.
- `outcome` is `pass` or `fail` with optional `failure` and `failedStep` when
  a failing act is attributed. A caught `UiWaitTimeoutError` can still pass; a
  failed act keeps its `failures` entry in the step.

To inspect a run, read `RunReport.replay` (a `.replay.zip` path) with
`readReplay`/`readReplaySync` from `opencode-drive/replay/node` (path or
`Uint8Array`): it returns the decoded `replay` plus `files`, `read`,
`readText`, `readFrame`, `readShot`, and `readVideo` by path inside the zip. The
`opencode-drive/replay` entry is browser-safe (schemas including
`TerminalFrame`, decoders, hashing, and `readReplay(bytes)`/`readReplaySync`
for `Uint8Array` zip bytes); node-only path reading, `ReplayStore`, and
`ReplayRecorder` live in `opencode-drive/replay/node`. Reads use the zip
central directory (only `replay.json` eagerly, frames inflated on demand,
stored shots zero-copy), `readFrame` only accepts `frames/` and validates the
schema, and `Source.tool` is an open string. Render a frame with `renderFrame`
from `opencode-drive/recording`, or validate a parsed `replay.json` with
`decodeReplay`/`decodeReplaySync`. Terminal `screenHash` is `sha256:` over styled spans
after trailing blank cells are trimmed and volatile text is masked (spinner
glyphs and the 8-cell activity bar, composer prompt suggestions (across styled spans when complete), devtools
runtime status, startup overlay, durations, clock times, ISO timestamps, and
`ses_/msg_/call_/prt_/per_/inv_/tool_` ids); image observations hash the PNG
bytes. `maskScreenText` and `screenHash` are exported from
`opencode-drive/replay` for reuse.

The replay tree viewer (a separate consumer, not shipped in this package)
groups replays by host signature and keys nodes by parent, semantic action
(streaming pacing dropped), and keyed-host screen/state hashes; the same action
reaching different screens splits into divergent siblings naming the differing
hosts, while all-unsettled steps share the fixed `"unsettled"` key. Every
replay sharing a node contributes its own panel per host for side-by-side
comparison.

## Reports And Paths

`OpenCodeDriver.useReport(options, program)` returns `{ value, report }`.
`OpenCodeDriver.make(options)` returns context + `settle()` and requires a
scope; always call `settle()` before leaving it. `RunReport` =
`{ artifacts, retained, recordings, compatibility, replay? }`, schema-validated
with branded absolute paths (`OpenCodeDriver.decodeAbsolutePath`,
`OpenCodeDriver.decodeRunReport`; `AbsolutePath` is exported there too).
`OpenCodeDriver.use` removes the artifact directory unless
`keepArtifacts: true`; media (screenshots, recordings, replay) lives under the
media root and remains for inspection.

- Isolated-instance state lives under `${artifacts}/home/...` (for example
  `home/.local/state/opencode/prompt-history.jsonl`); screenshots land under
  the media directory.
- Set `OPENCODE_DRIVE_MEDIA_DIR=$PWD/.drive-output` (gitignored) when running
  probes from an agent: the default media root is under the system tmpdir with
  a per-run id, so every run triggers a fresh outside-the-project permission
  prompt; a stable in-workspace directory avoids it.
- `ctx.opencode` is the generated SDK client; `ctx.environment` + `ctx.directory`
  point external processes (for example `opencode2 run`) at the isolated
  service. They share sessions and simulated LLM; Drive does not drive or record
  their terminals.

## Script-Writing Rules Of Thumb

- Timeout severity is split: `UiWaitTimeoutError` (a wait or absent numeric
  target) is catchable — branch on "did X appear in time?" with
  `Effect.catchTag("UiWaitTimeoutError", ...)`. `UiTimeoutError` (an
  unanswered UI RPC) aborts the whole run even when caught.
- The server projection (`ctx.opencode.message.list`) is ground truth for
  whether a prompt landed. The screen and `prompt-history.jsonl` can mislead.
- `ctrl+c` on an empty composer exits the TUI and kills the run
  (`RpcClientDefect: connection closed`); use `ctrl+u` to clear leftover
  composer text.
- Effect v4: use `Effect.catch`, not `Effect.catchAll`.
- Seeded state-machine probes stream every chosen transition to stderr and
  must write `state-machine-failure.json` on any failure, including terminal
  verify phases (`state-machine.ts` exports `saveFailure`).
- Interrupting a busy session takes **two** escape presses within 5 seconds
  (the first arms, the second fires `session.interrupt`). A single
  `press("escape")` is a no-op for interruption.
- `env` `stop` on `"server"` mid-stream abandons the in-flight served reply
  (deliberate detach, not a failure); `env` `start` attaches the LLM stub to
  the replacement service. Pass `OPENCODE_DRIVE_DB=...` so both generations
  share a database (see `quiescence-restart.ts`).
- Script cancellation is Effect interruption and runs scoped finalizers; never
  add `AbortSignal` or Promise cancellation wrappers.

## Report Drive Issues

Drive is a work in progress. While using it, file a GitHub issue on
`anomalyco/opencode-drive` for anything that surprises you or that you wish
existed; do not just work around it silently. Check `gh issue list` first and
comment on an existing issue instead of opening a duplicate.

Worth an issue:

- Wrong, confusing, or silent failures: an empty error message, a `press`
  string that typed literally, a timeout with no frame, a hang in settlement.
- Stale dependencies or protocol drift: a pinned `@opencode/client` that
  cannot decode a current server response.
- Documentation gaps: something this skill or the README should have said.
- Wish-list items: a capability you had to hand-roll in a script (filesystem
  helper, frame-to-text helper, assertion pattern) that other scripts would
  reuse.

Keep OpenCode bugs out of the Drive tracker. When Drive merely exposed a
server or TUI defect, note the Drive-side workaround in the probe or README and
report the defect in `anomalyco/opencode` (or Kit's todo tracker when a public
issue is premature).

```bash
gh issue create -R anomalyco/opencode-drive --label bug \
  --title "press: string with '+' is typed literally instead of parsed as a chord" \
  --body "Drive <version>. Script excerpt, expected vs actual, log path."
```

Include the Drive version, the OpenCode revision under test, the smallest
script excerpt that shows it, expected versus actual, and the artifact, replay,
or log path. Never include credentials or private project data.

## Cleanup

`OpenCodeDriver.use` removes its artifact directory unless
`keepArtifacts: true`. Media output (screenshots, recordings, replay) is kept
under the media root for inspection; delete old `.drive-output` /
`<tmp>/opencode-drive/output` directories yourself when no longer needed.
