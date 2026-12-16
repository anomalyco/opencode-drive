# OpenCode Driver Architecture

This guide describes the v3 architecture behind the public API in
[OpenCode Driver API](./open-code-driver-api.md). Drive is script-only: one
default-exported `OpenCodeDriver.use` program owns one isolated OpenCode
instance, drives declared hosts through one `act` dispatcher, and records
`replay-v1` steps by default.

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
    default ReplayRecorder over ReplayStore (replay-v1)
  HostsContext
    act, hosts, opencode, environment, directory, artifacts, fs, network?
```

The names distinguish client kinds:

- **`tui()`** is an OpenCode frontend process with a terminal surface. Its
  queries expose `capture()`, `screenshot()`, `state()`, `snapshot()`,
  `matches()`, `getElement()`, `getNode()`, `waitFor()`, and (when
  `recording: true`) `recording`.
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
interface Host<Instance, Ops, Queries, Helpers, Open, E> {
  kind: string
  surface?: "terminal" | "image"
  open: Open
  meta?: Record<string, unknown>
  lifecycle: boolean
  backgroundOps?: ReadonlyArray<string>
  prepare?(ctx: PrepareContext): Effect<void>
  start(ctx: HostContext): Effect<Instance, HostError, Scope.Scope>
  act(i: Instance, op: K, args: Ops[K]["args"]): Effect<Ops[K]["reply"], E>
  observe?(i: Instance): Effect<Observation>
  stop(i: Instance): Effect<void>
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
  tracks every client slot as a `Ref<Option<Instance>>`. Acts and queries on an
  unopened or closed slot fail `HostError { reason: "not-open" }`.
- The driver races the program against backend failure `prepared.failure` and
  against any open host process that exits unexpectedly. An unexpected exit
  fails the run.
- Settlement is one terminal operation: validate queued and active LLM answers,
  stop active hosts, finish recording timelines, export recordings, validate
  static tool settlement, clear dynamic tool registrations and drain
  invocations, and finalize the replay. `OpenCodeDriver.use` wraps the program
  in an uninterruptible acquire-use-release boundary so failure still settles
  and finalizes replay; `OpenCodeDriver.make` attaches scope finalizers and
  requires explicit `settle()`.

## Startup order

1. Validate host ids and bind tool hosts into one static `ToolController` and
   one dynamic registration batch. Reject more than one `llm()` host.
2. Prepare the isolated project: seed `project.files`, read fixture configs,
   deeply merge `config`/`tuiConfig`, run host `prepare` hooks, run `setup`,
   append static tool plugin configuration to `config.plugins` after `setup`,
   write normalized JSON, and optionally commit the Git baseline.
3. Create the `OpenCodeInstance` (isolation env, manifest directory, optional
   chaos proxy, free ports) and prepared driver with manual server launch.
4. Create the step recorder. With no custom `recorder` and `replay !== false`,
   create the default `ReplayRecorder` over `ReplayStore` at
   `<media>/replay`. Add scope finalizers so replay finalizes on failure.
5. Start the server generation, attach service bindings, bind tool controls and
   attach dynamic tool specs, then start every `open: "auto"` host in
   declaration order.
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
- Background ops (`llm` `respond`, and tool handle callbacks via
  `reserve`/`complete`) never take the foreground semaphore. Their hosts or
  callbacks reserve a step when work starts and complete it when work ends.
  Failure before a background step is reserved is still recorded as a failed
  step.
- Hosts implement `act` against raw endpoint clients, never by calling their
  own helpers. `submit` is one step; tool helpers go through `act`;
  `click`/`focus` with numeric targets do one `state()` lookup rather than
  polling.
- Error tags pass through unchanged; `HostError` adds unknown/not-open/
  lifecycle failures.

## Host implementations

### TUI hosts

`tui()` starts a headless frontend through the simulation connector with an
explicit server connection. It negotiates protocol compatibility, waits for
the composer before the program starts, reports its compatibility to the run
report, optionally starts a terminal recording, and observes unexpected process
exit. Its `observe` captures the raw terminal frame. Queries wrap wait methods
with the recorder's `settled` hook after success.

Each recording has a raw timeline, optional `*.marks.jsonl` annotations,
`*.keypresses.jsonl` semantic inputs, and `*.pointers.jsonl` real mouse
positions. Settlement finishes timelines and exports MP4s; finished paths are
collected on the run report even for hosts stopped mid-run.

### Rune (`gui`) hosts

`gui()` launches the `opencode-desktop` Rune app per host with its own
directory under `<artifacts>/hosts/<id>/`, manifest, logs, endpoint port, and
`RUNE_DIRS_ROOT`, keeping multiple hosts and TUIs from colliding. It builds a
checkout with `cargo build -p opencode-desktop` when no binary is given,
connects over the image surface, waits for the composer's configured model
picker before the program starts, reports compatibility, and races unexpected
exit like other hosts. Its host metadata records `viewport`, `scale`, and
`theme`; it has no terminal recording.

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
normal request arrives unanswered. Timeout options come from the `llm()` host
and the driver's `llm` option.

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
- Settlement drains dynamics, clears the dynamic registration set, checks the
  static controller for pending calls, and fails on unsettled foreground static
  calls. Detached background shells are excluded and interrupted at shutdown.

## Replay architecture

`packages/drive/src/replay/` contains:

- `schema.ts`: Effect Schemas and types for `replay-v1` (`Replay`, `Host`,
  `Source`, `Action`, `Round`, `StepAction`, `Observation`, `Event`,
  `Boot`, `Step`, `Outcome`) with `decodeReplay`/`encodeReplay` helpers.
- `hash.ts`: `maskScreenText`, `screenHash` (styled spans + masking),
  `imageHash`, `sha256Hex`.
- `store.ts`: `ReplayStore.make(dir, options)` — content-addressed
  `frames/<sha>.json` and `shots/<sha>.<ext>`, serialized writes behind a
  `Semaphore(1)`, `appendStep`, `updateStep`, `upsertHost`, `setBoot`,
  `setOutcome`, and atomic `finalize()` returning `replay.json`.
- `recorder.ts`: `ReplayRecorder` implements `StepRecorder`: registration and
  boot, foreground `step` with observations and pending PNG rendering,
  background `reserve`/`complete`, `settled` re-observation and wait
  descriptions, events, and finalize with outcome/failed-step attribution.

The recorder observes terminal hosts through `capture()` and image hosts
through their PNG frame, writes a frame document for each observation, and
renders a PNG only for a step's final observation (when the next step starts or
at finalize). Every file is content-addressed so repeated screens share bytes.
Foreground actions and background completions can interleave, so all store
writes serialize through the store lock while LLM streams stay unserialized on
the foreground act lock.

The replay tree viewer is a separate consumer of the format: it reads replay
documents and builds a tree in memory keyed by parent, semantic action, and
combined host state hashes, so repeated runs share prefixes and differing
screens after the same action become badged sibling nodes. Drive only writes
the format; the tree is derived from it.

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
scripted/renderer markers). The per-run manifest in `<artifacts>/drive/` plus
`OPENCODE_DRIVE` and `DRIVE_REGISTRY_DIR` is how the TS TUI, Rust TUI, and Rune
learn endpoints, viewport, media directory, and recording timeline.
`ctx.environment` exposes the isolation variables for external processes.

## Dependency direction

```text
project     -> Effect and Schema
simulation  -> canonical protocol and Effect RPC
driver      -> project + simulation + instance + recording
host        -> driver + instance + replay
replay      -> protocol types + recording renderer
cli         -> driver/script tooling + simulation
```

Lower-level modules do not import the package root or driver/host barrels.
`host` modules may reference driver types; driver modules reference host
types/builders for hosts mode.

## Public entry points

- `opencode-drive`: `OpenCodeDriver`, `Llm`, host builders (`tui`, `gui`,
  `llm`, `tool`), `Tool`, `HostError`, protocol namespaces, errors, types.
- `opencode-drive/driver`: driver namespace and types.
- `opencode-drive/llm`: pure LLM output schemas and constructors.
- `opencode-drive/recording`: timeline/annotation/pointer/export utilities.
- `opencode-drive/replay`: `replay-v1` schemas, hashing, store, recorder.
- `opencode-drive/client`: canonical simulation protocol schemas.
- `opencode-drive/frame`: terminal frame utilities.

`defineScript` and `opencode-drive/script` are removed in v3.
