# OpenCode Driver Architecture

This guide describes the v3 architecture behind the public API in
[OpenCode Driver API](./open-code-driver-api.md). Drive is script-only: one
default-exported `OpenCodeDriver.use` program owns one isolated OpenCode
instance, drives declared hosts through one `act` dispatcher, and exports
nothing unless `run` is given `--export replay`, `--export video`, or both.

## Domain model

A run is a scope containing:

```text
Run scope
  OpenCodeProject
    isolated artifact root and project directory
    project files, merged config, host prepare hooks, setup, static tool plugins, optional Git baseline
  OpenCodeInstance
    server process (one per generation) and isolated home/state
    per-run manifest under <artifacts>/drive/
    chaos proxy (when network: true)
    chaos proxy connection registry
  OpenCodeServer / PreparedDriver
    backend simulation attachment (LLM + tools)
    LLM controller and responder
    tool controller and dynamic producer
    generated OpenCode SDK client
  Hosts
    tui()   terminal surface, recording, manual/auto lifecycle
    gui()   image surface, Rune desktop, manual/auto lifecycle
    llm()   service host, background answer recording
    tool()  static adapter or dynamic tool host, optional handle callback
  Environment
    reserved "env" host: start/stop/restart clients and "server", network/cut/heal
  StepRecorder
    default ReplayRecorder over ReplayStore (replay-v1) when "replay" is exported, or a custom recorder override
  HostsContext
    act, hosts, opencode, environment, directory, artifacts, fs, network?
```

The names distinguish client kinds:

- **`tui()`** is an OpenCode frontend process with a terminal surface. Its
  queries expose `capture()`, `screenshot()`, `state()`, `snapshot()`,
  `matches()`, `getElement()`, `getNode()`, `waitFor()`, and the always-present
  `recording` query (a no-op for `mark` when video is not exported).
- **`gui()`** is the Rune desktop app over the canonical image surface. It has
  the same UI actions and queries minus `capture`, plus `captureImage()`.
- **`llm()`** is a service host for the simulated model provider. It has one
  background op `respond` and queries `queue`, `send`, `serve`, `title`,
  `calls`, and `take`.
- **`tool()`** controls a static built-in adapter (`shell`, `webfetch`,
  `websearch`, `write`) or a dynamic provider-backed tool. Ops are
  `progress`, `succeed`, `fail`; queries are `calls` and `take`.
- **`act`** is the only action entry point. Helpers on `ctx.hosts.<id>` call
  `act`; queries inspect state and are not actions.
- **`env`** is built into the driver and reserved. It is the only place host
  lifecycle and network conditions change.

The host interface mirrors Tear's host contract with types carried as
parameters so host ids, ops, arguments, replies, and helpers infer from the
declaration:

```ts
interface Host<
  Instance,
  Ops extends OpMap,
  Queries,
  Helpers,
  Open extends "auto" | "manual" = "auto",
  E = never,
> {
  readonly kind: string
  readonly surface?: "terminal" | "image"
  readonly open: Open
  readonly meta?: Record<string, unknown>
  readonly lifecycle: boolean
  readonly backgroundOps?: ReadonlyArray<string>
  prepare?(ctx: PrepareContext): Effect.Effect<void>
  start(ctx: HostContext): Effect.Effect<Instance, HostError, Scope.Scope>
  act<K extends keyof Ops & string>(
    i: Instance,
    op: K,
    args: Ops[K]["args"],
  ): Effect.Effect<Ops[K]["reply"], E>
  observe?(i: Instance): Effect.Effect<Observation, unknown>
  stop(i: Instance): Effect.Effect<void>
  queries(i: Instance, ctx: QueryContext): Queries
  helpers(act: BoundAct<Ops, E>): Helpers
}
```

Builders preserve literal `open` types. `OpenCodeDriver.use<const HS>`
rejects `"env"` and `"server"` as host keys at compile time and runtime, builds
the typed `act` dispatcher from each host's op map, and binds helpers to that
dispatcher. Parameterless ops take no `args` field.

## Ownership and scopes

- `OpenCodeProject` creates a unique `run-<uuid>` artifact directory and
  removes it on scope close unless `keepArtifacts: true`. Media (screenshots,
  recordings, replay) lives under the media root, outside the artifact removal
  by default.
- Each client host runs in a forked child scope. `env` `stop` closes that
  scope, clears the host's instance ref and cached query object, and keeps its
  recording handle for settlement. `env` `start` forks a fresh scope and
  starts the host again. Server generations share stable endpoints so retained
  TUIs and SDK clients reconnect to the replacement service.
- The environment owns the server start/stop state (one server per run) and
  tracks every host slot as a `Ref<Option<Instance>>`. Acts and queries on an
  unopened or closed slot fail `HostError { reason: "not-open" }`.
- The driver races the program against backend failure `prepared.failure` and
  against any open host process that exits unexpectedly. An unexpected exit
  fails the run.
- Settlement is one terminal operation: validate queued and active LLM answers,
  drain and clear dynamic tool registrations and invocations, stop active
  hosts, finish recording timelines and export recordings, validate static tool
  settlement, and finalize the replay. `OpenCodeDriver.use` wraps the program
  in an uninterruptible acquire-use-release boundary so failure still settles
  and finalizes replay; `OpenCodeDriver.make` attaches scope finalizers and
  requires explicit `settle()`.

## Startup order

1. Validate host ids (rejecting reserved `env`/`server` keys and duplicate
   tool host names) and bind tool hosts into one static `ToolController` and
   one dynamic registration batch. Reject more than one `llm()` host.
2. Prepare the isolated project: seed `project.files`, read fixture configs,
   deeply merge `config`/`tuiConfig`, run host `prepare` hooks, run `setup`,
   append static tool plugin configuration to `config.plugins` after `setup`,
   write normalized JSON, and optionally commit the Git baseline.
3. Create the `OpenCodeInstance` (isolation env, manifest directory, optional
   chaos proxy, free ports) and prepared driver (server not started yet).
4. Create the step recorder. With no custom `recorder` and `"replay"`
   exported, create the default `ReplayRecorder` over `ReplayStore` in the
   run media directory (namespaced `<media>/.replay-<id>-<pid>-<uuid>.staging`
   directory, streamed into one `replay-<runId>.replay.zip` at finalize). Add
   scope finalizers so replay finalizes on failure.
5. Bind tool controls, start the server generation (attaching LLM/tool service
   bindings), attach dynamic tool specs, then start every `open: "auto"` host
   in declaration order.
6. Capture the boot replay observation after all auto hosts registered. Build
   the `act` runtime, per-host helper/query proxies, `network` (if enabled),
   SDK client, filesystem, and context. Run the program.

The fatal timeout guard lives here: any `UiTimeoutError` (an unanswered UI RPC)
from an act, helper, query, or host observation fails the run even when the
program catches it. `UiWaitTimeoutError` stays catchable.

## `act` execution model

`makeAct` builds one dispatcher with one foreground `Semaphore(1)`:

- `action.host === "env"` routes to the environment implementation.
- Otherwise the host slot must be open; `host.act` runs under the foreground
  semaphore and is wrapped by `recorder.step(action, apply)`.
- Background work never takes the foreground semaphore: `llm` marks
  `respond` in `backgroundOps` and records its answer as a reserved/completed
  step, and tool `handle` callbacks record `progress`/`succeed`/`fail` the
  same way. Failure before a background step is reserved is still recorded as
  a failed step.
- Hosts implement `act` against raw endpoint clients, never by calling their
  own helpers. `submit` is one step; tool helpers go through `act`;
  `click`/`focus` with numeric targets do one `state()` lookup rather than
  polling.
- Error tags pass through unchanged; `HostError` adds `not-open`,
  `unknown-op`, `not-lifecycle`, `already-open`, and `start-failed`
  failures.

## Host implementations

### TUI hosts

`tui()` starts a headless frontend through the simulation connector with an
explicit server connection. It negotiates protocol compatibility, waits for
the composer before the program starts, reports its compatibility to the run
report, starts a terminal recording when `"video"` is exported, and observes
unexpected process exit. Its `observe` captures the raw terminal frame. `waitFor`, `getElement`,
`getNode`, and `screenshot` capture a settle cutoff when the query begins and
call the recorder's `settled` hook only on success; queries are not actions.

Each recording has a raw timeline, optional `*.marks.jsonl` annotations,
`*.keypresses.jsonl` semantic inputs, and `*.pointers.jsonl` real mouse
positions. Settlement finishes timelines and exports MP4s; finished paths are
collected on the run report even for hosts stopped mid-run.

### Rune (`gui`) hosts

`gui()` launches the `opencode-desktop` Rune app per host with its own
directory under `<artifacts>/hosts/<id>/`, manifest, logs, endpoint port, and
`RUNE_DIRS_ROOT`, keeping multiple hosts and TUIs from colliding. It builds a
checkout with `cargo build -p opencode-desktop` when no binary is given,
connects over the image surface, waits for the composer (and the configured
model picker when `config.model` is set) before the program starts, reports
compatibility, and races unexpected exit like other hosts. Its host metadata
records `viewport`, `scale`, and `theme`. For video exports it writes
`recording: { video, fps: 30 }` into the launch manifest and finishes Rune's
native recording through `ui.recording.finish` (offered as an optional
capability); older Rune builds without that capability still boot, and replay
falls back to `shots/*.png` observations for that host.

### LLM host

The `llm()` host attaches to the prepared driver's `LlmController`. Normal
requests get a call id on arrival (`llm#1`, `llm#2`, …). The host subscribes
to the controller's answer listener: when an answer starts it reserves an
`llm` `respond` step with `{ call }`; when it ends it completes the step with
the actual outputs (including synthetic `finish("stop")`) and status
`completed | interrupted | abandoned`. The answer stream runs outside the
foreground act lock so UI acts, interrupts, and server stops keep working while
responses stream. Title requests use a separate handler (default
`"OpenCode Drive"`) and record replay events on the LLM host, not steps.

If no `llm()` host is declared, an internal controller still attaches to the
backend endpoint so protocol behavior is unchanged; settlement fails if a
normal request arrives unanswered. Request and settlement timeouts come from
the `llm()` host, falling back to the driver's `llm` option (30s defaults).

### Tool hosts

All `tool()` hosts coordinate through one pre-project `ToolController` and one
`ToolProducer` batch:

- Static adapters are declared before project preparation. After `setup`
  completes, Drive appends their OpenCode plugin configuration to
  `config.plugins` (before config JSON is written) so OpenCode intercepts the
  chosen built-in tool names. Undeclared tools use real OpenCode
  implementations.
- Dynamic specs attach atomically in one batch after the server starts. Dynamic
  effective names (including flattened namespaces) may not collide with static
  adapters. A late tool host is not possible: all tool hosts are declared up
  front.
- Each host has a `take()` queue view (exact-id waiters take precedence over
  generic waiters) and enforces settlement-once via the controller. Claims
  track terminal calls briefly for replay/idempotence. `take` returns only
  `id`, `input`, and `awaitCancelled`; mutations go through `act` so they are
  recorded.
- Optional `handle` callbacks run for each call in the host scope. Each
  progress/succeed/fail they perform records a reserved/completed background
  step. Cancellation or transport disconnect interrupts the handler and skips
  terminal settlement.
- Settlement drains dynamics and clears the dynamic registration set, then
  checks the static controller for pending calls. Any pending static call fails
  settlement except detached background shells, which are excluded and
  interrupted at shutdown.

## Replay architecture

`packages/drive/src/replay/` contains:

- `schema.ts`: Effect Schemas and types for `replay-v1` (`Replay`, `Host`,
  `Source` with open-string `tool`, `Action`, `Round`, `StepAction`,
  `Observation`, `Event`, `Boot`, `Step`, `Outcome`, plus `Json`/`Surface`)
  and `TerminalFrame` (`opencode-terminal-frame-v1`) with sync and async
  `decodeReplay`/`encodeReplay` helpers.
- `hash.ts`: `maskScreenText`, `screenHash` (styled spans + masking of
  spinners, durations, clocks, timestamps, ids, composer suggestions, and
  devtools/startup chrome), `imageHash`, and a browser-safe pure-JS
  `sha256Hex` (no `node:crypto`).
- `archive.ts`: browser-safe zip helpers — `encodeReplayArchive` (JSON
  DEFLATE, PNG/other STORE), central-directory indexing in
  `openReplayArchive` so only `replay.json` inflates eagerly (stored entries
  are zero-copy views, frames inflate on demand), `readReplay`/`readReplaySync`
  for `Uint8Array` bytes (validating `frames/` entries against
  `TerminalFrame`), and `ReplayArchiveError`.
- `index.ts`: the browser-safe `opencode-drive/replay` entry (schemas,
  decoding, hashing, byte archive reader/writer).
- `node.ts`: the Node-only `opencode-drive/replay/node` entry — path-reading
  `readReplay`/`readReplaySync`/`decodeReplayArchive` plus `ReplayStore`
  and `ReplayRecorder`.
- `store.ts`: `ReplayStore.make(mediaDir, options)` (id, source, hosts) —
  content-addressed `frames/<sha>.json` and `shots/<sha>.<ext>` staged in a
  per-store namespaced `<mediaDir>/.replay-<id>-<pid>-<uuid>.staging/`,
  serialized writes behind a `Semaphore(1)`,
  `writeFrame`/`writeShot`/`renderShot`,
  `appendStep`/`updateStep`/`upsertHost`/`setBoot`/`setOutcome`, and
  atomic `finalize()` streaming entries through fflate `Zip` to
  `replay-<id>.replay.zip`, removing the staging folder, and returning the
  archive path.
- `recorder.ts`: `ReplayRecorder` implements `StepRecorder`: registration and
  boot, foreground `step` reserving its store slot before applying the action,
  background `reserve`/`complete`, `settled` (wait cutoff captured when the
  wait begins) re-observing and recording wait descriptions under
  `meta.waits`, events, and finalize with outcome/failed-step attribution.

The default recorder targets the run media directory `<media>`
(`<media-root>/<run-id>`, defaulting to
`<system tmp>/opencode-drive/output` and overridable with
`OPENCODE_DRIVE_MEDIA_DIR`). `finalize()` atomically writes
`<media>/replay-<runId>.replay.zip` (JSON DEFLATE, PNG STORE; paths inside
unchanged: `replay.json`, `frames/`, `shots/`), removes the
namespaced `<media>/.replay-<id>-<pid>-<uuid>.staging/` folder, and `run` prints
`replay: <absolute path>` to stdout. `RunReport.replay` carries the archive
path. Without `"replay"` export (or with a custom `recorder`) the default
replay recorder does not run; `--export video` alone writes no replay archive.
The single archive makes a replay easy to copy and lets a viewer read
`replay.json` or individual screenshots through the zip central directory
without extracting everything.

Boot observations are captured after auto hosts start with `settled: true`;
terminal boot entries store `frame` and `screenHash` without rendering a
screenshot, while image boot entries store `screenshot`, `screenHash`, and
`snapshot` when available. Steps observe every live surface host after the
action and render a terminal step's PNG screenshot only for its final
observation (flushed when the next step starts or at finalize). Terminal
frames are stored as content-addressed frame documents and image captures as
content-addressed shots, so repeated screens share bytes.

Foreground actions and background completions can interleave, so recorder and
store writes serialize through their locks while LLM streams stay unserialized
on the foreground act lock.

The replay tree viewer is a separate consumer of the format (not part of this
package): it reads replay archives (via `readReplay`) or `replay.json`
documents and builds a tree in memory keyed
by parent, semantic action, and combined host state hashes, so repeated runs
share prefixes and differing screens after the same action become badged
sibling nodes. Drive only writes the format; the tree is derived from it.

## Transport seam

`SimulationConnector` owns WebSocket acquisition, `simulation.handshake`
negotiation, schema validation, request correlation, interruption, and
connection failure. The driver receives the connector as an Effect service and
does not expose it in userland. The UI connection is request-response JSON-RPC;
the LLM backend receives unsolicited `llm.request` notifications; the tool-only
backend keeps ordered `tool.invocation` and `tool.cancel` notifications on one
validated stream and does not call `llm.attach`. Compatibility policy is
`"preferred"` (negotiate when supported, report explicit legacy fallback) or
`"required"` (fail before the program runs on skew).

## Project and environment

Neutral project contracts live in `src/project.ts`:

```text
Project, Setup, SetupContext, ProjectFileSystem, OpenCodeConfig, OpenCodeTuiConfig
```

Configuration is applied in order: seed project files; read fixture
`opencode.jsonc` and V2 `cli.json`; deep-merge `config`/`tuiConfig`; run host
`prepare` hooks; run `setup`; append static tool plugin configuration to
`config.plugins`; write normalized JSON; optionally commit Git baseline with
fixed identity and timestamp. `project.git: true` refuses to
replace existing Git metadata. `fs.writeFile` stays inside the project and
rejects symlinks, directories, absolute paths, escapes, and `.git` writes.

The isolated instance passes isolation variables to children
(`OPENCODE_SIMULATE`, `OPENCODE_CONFIG_DIR`, `OPENCODE_DB`,
`OPENCODE_TEST_HOME`, `XDG_*`, `DRIVE_REGISTRY_DIR`, `OPENCODE_DRIVE_MEDIA_DIR`,
scripted/renderer markers); `OPENCODE_DRIVE_DB` (default `:memory:`) selects
the child's `OPENCODE_DB` so server generations can share a file-backed
database. The per-run manifest in `<artifacts>/drive/<name>.json` (selected by
`OPENCODE_DRIVE`) plus `DRIVE_REGISTRY_DIR` is how the TS TUI and Rust TUI
learn endpoints, viewport, media directory, and recording timeline; Rune hosts
get their own manifest under `<artifacts>/hosts/<id>/drive/` for the endpoint,
media, viewport, display, and optional native video recording destination.
`ctx.environment` exposes the isolation
variables for external processes.

## Dependency direction

```text
project     -> Effect and Schema
simulation  -> canonical protocol and Effect RPC
replay      -> protocol types + recording renderer
recording   -> protocol types + frame
instance    -> process + discovery + tool controller
tool        -> project + simulation
driver      -> project + simulation + instance + recording + replay + tool
host        -> driver + instance + replay + tool
cli         -> script tooling + instance process
```

Lower-level modules do not import the package root or driver/host barrels.
`host` modules may reference driver types and driver modules reference
host types/builders for hosts mode, so `driver` and `host` are mutually
dependent at the directory level.

## Public entry points

- `opencode-drive`: `OpenCodeDriver`, `Llm`, host builders (`tui`, `gui`,
  `llm`, `tool`), `Tool`, `HostError`, protocol namespaces, errors, types.
- `opencode-drive/driver`: driver namespace and types.
- `opencode-drive/llm`: pure LLM output schemas and constructors.
- `opencode-drive/recording`: timeline/annotation/pointer/export utilities.
- `opencode-drive/replay`: browser-safe `replay-v1` schemas
  (`TerminalFrame` included), hashing, and lazy zip byte reader/writer.
- `opencode-drive/replay/node`: Node-only path reader, store, recorder, and
  PNG rendering.
- `opencode-drive/client`: canonical simulation protocol schemas.
- `opencode-drive/frame`: terminal frame utilities.

The CLI exposes only `opencode-drive run <script>`, `check <script>`, and
`script init <file>`; there are no live-instance commands or target flags.
The OpenCode checkout or command comes from the script's `opencode` option
(`dev`, `command`, `env`, `compatibility`), and Rune from
`gui({ binary | checkout })`. `run` rejects arguments after `--`.
`defineScript` and `opencode-drive/script` are removed in v3.
