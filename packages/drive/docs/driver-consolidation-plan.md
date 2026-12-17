# Driver Consolidation Plan

## Goal

Make one Effect-native runtime the single owner of OpenCode Drive lifecycle
behavior: script-only CLI, contiguous project configuration, structured run
evidence, protocol negotiation, Tear-style hosts with one raw `act`, and a
default `replay-v1` recorder. The legacy live CLI and `defineScript` are
removed; the end state is documented in
[OpenCode Driver API](./open-code-driver-api.md) and
[OpenCode Driver Architecture](./open-code-driver-architecture.md).

## Status: implemented in v3 (historical plan)

Completed:

- **Consolidation (v1)**: one scoped Effect lifecycle, typed OpenCode SDK,
  structured reports, and negotiated simulation compatibility.
- **Tools and semantic UI (v1.x)**: provider-neutral tool lifecycle and
  semantic UI snapshots.
- **Script-only CLI (v3)**: only `run`, `check`, and `script init`;
  no live instances, daemon, control socket, global registry, or
  `--command.*` flags. The per-run manifest and isolation environment stay.
- **Hosts and `act` (v3)**: `tui()`, `gui()`, `llm()`, `tool()`;
  typed `act`; environment lifecycle and network operations; LLM call ids on
  arrival and background answer recording; one coordinated tool controller and
  producer batch; `gui()` host isolation for Rune.
- **Replay recording (v3)**: `replay-v1` schema, masked screen hash,
  content-addressed store, and `ReplayRecorder` enabled by `run --export replay`
  (or `--export replay,video`); one `replay-<runId>.replay.zip` archive and
  `RunReport.replay`. Exports print one `replay:`/`recording:` line each on
  stdout; recording files are `recording-<hostId>.mp4`.
- **Legacy API removal (v3)**: `defineScript`, the primary-TUI driver
  capabilities, Electron Playwright desktop, live CLI, and remaining
  stopgap options are removed. Scripts declare hosts and use `act`.

## Invariants

- `OpenCodeDriver.use({ hosts }, program)` is the default safe lifecycle
  boundary; `OpenCodeDriver.make({ hosts })` takes the same single options
  argument, requires a scope, and returns context plus explicit terminal
  `settle()`.
- Scripts are Effect-only. `setup`, program, host actions, queries, and
  settlement return Effects; `llm.serve` handlers return Streams. There is no
  Promise API, compatibility shim, or `AbortSignal` cancellation convention.
- `hosts` is declared up front and `act({ host, op, args })` is the one
  action entry point. `ctx.hosts.<id>` helpers call `act`; queries read
  state and never mutate; host lifecycle and system conditions change only
  through the reserved `env` host.
- UI host ops and helpers mirror the canonical frontend simulation
  protocol in `src/client/protocol.ts`; only `submit` and `screenshot` are
  Drive-local conveniences. Backend LLM, tool, and network control stay in
  scripts, never CLI command flags.
- One `llm()` host per run; answers stream outside the foreground act lock;
  settlement fails on any unanswered normal LLM request.
- All tool hosts share one pre-project static controller and one dynamic
  producer batch. Static tool plugin configuration is appended to
  `config.plugins` after `setup` and before the project is written;
  settlement fails on unsettled foreground static calls, while detached
  background shells are excluded and interrupted at shutdown.
- Client hosts (`tui`, `gui`) are the only lifecycle hosts. `env` `start`
  accepts manual clients or `"server"`; `env` `stop` accepts open clients or
  `"server"`. Stopped host recordings remain in `RunReport.recordings`.
- Exports are CLI-only and off by default: `run --export replay|video|replay,video`
  (no script option or environment variable); the replay recorder runs only
  when `"replay"` is exported (a custom `recorder` still overrides it) and
  every TUI host records when `"video"` is exported. `RunReport.replay` is a
  schema-validated branded `AbsolutePath`. Replay finalizes on success, program
  failure, settlement failure, and startup failure after the recorder exists.
- Protocol compatibility is reported truthfully; legacy fallback is never
  described as negotiated compatibility. `UiTimeoutError` is run-fatal even
  when caught; `UiWaitTimeoutError` is catchable.
- Every process, socket, host scope, recording timeline, and temporary project
  has one lifecycle owner. `RunReport` filesystem paths are schema-validated
  branded `AbsolutePath` values.

## Completed phases

### Phase 0: Release correctness

MIT license, Bun runtime metadata, deterministic off-grid terminal frames,
accurate skill examples, and release validation.

### Phase 1: Deterministic configuration

Semantic `OpenCodeConfig` / `OpenCodeTuiConfig` JSON types, `project` /
`config` / `tuiConfig` / `setup` options, deep merge over fixture JSONC,
normalized `.opencode/opencode.jsonc` and `.opencode/cli.json`, optional Git
baseline with fixed identity and timestamp.

### Phase 2: Effect program runner

`opencode-drive run <module>` type-checks a default-exported, fully provided
Effect module before importing it, bundles local imports, runs in an isolated
Bun process, and rejects command flags and arguments after `--`.

### Phase 3: One lifecycle engine

Server-generation controller, Effect UI implementation with effectful polling,
named TUI supervision without duplication, shared settlement and recording
finalization.

### Phase 4: Structured run evidence

Branded `AbsolutePath` schema, `RunReport` with artifacts, retention,
recordings, and compatibility; schema decode helpers; atomic reporting.

### Phase 5: Protocol compatibility

Canonical `simulation.handshake` schemas and capabilities, negotiated role /
version / required capabilities, `preferred` and `required` policies, explicit
legacy fallback records.

### Phase 6: Script-only CLI

Removed the live-instance commands `start`, `send --command.ui.*`, `stop`,
`list`, `dir`, `init --name`, `restart`, and `prune`, along with live
recording flags, daemon, control socket, and global registry. Kept `run`,
`check`, `script init`, per-run manifest, isolation env, and managed-service
discovery for scripted processes. `--dev`/`--gui` CLI flags were dropped:
the target comes from script options.

### Phase 7: Hosts and `act`

`src/host/`: host types and `makeAct`, environment controller, `tui()`,
`gui()`, `llm()`, `tool()` builders, typed helpers/queries, lifecycle ops
`start`/`stop`/`restart`, chaos ops `network`/`cut`/`heal`, background
answer recording, tool handle callbacks, per-host Rune isolation. Replaced
`defineScript`, primary/extra TUI capabilities, static/dynamic tool controls,
Electron desktop, and manual/gui-rune launch modes.

### Phase 8: Replay recording in `act`

`src/replay/`: `replay-v1` schema, masked terminal screen hash and image hash,
content-addressed store, and `ReplayRecorder`. Enabled by `--export replay`; records foreground
acts, reserved/completed LLM and tool background steps, boot and per-host
observations, waits/settled flags, failures/outcome, and `failedStep`.
Wait cutoffs are captured when waits begin, foreground step slots are reserved
before execution, and settled observations merge over prior captures.
Reported via `RunReport.replay`.

## Follow-ups

- Replay tree viewer page consuming replay archives and `replay.json` with `buildTree`
  dedupe, divergence badges, and side-by-side host panels.
- Optional in-app protocol capability `ui.step` (apply, wait for app idle,
  return frame and state hash) to remove the post-action capture race; same
  format.
- Tear converter / `driveHost(...)` adapter so Tear tests can reuse a Drive
  host set and Drive replays can join a Tear tree.
- Declarative replay scripts (`choose`, `opencode-drive replay`) and app data
  model `stateHash` for cross-path state links.

## Verification gates

- `bun run check` in `packages/drive` after public type or CLI changes.
- Focused Effect tests with `@effect/vitest` and Drive's fake OpenCode
  endpoint for host/runtime/replay changes; targeted CLI tests for CLI changes.
- `bun run release:validate` and packed-artifact inspection before
  publication.
- Real OpenCode v2 smoke tests when a checkout is available.

## Explicit non-goals

- Live interactive CLI control of persistent instances.
- Generic terminal automation.
- Noncanonical CLI protocol aliases.
- Backend LLM, tool, or network control through shell flags.
- Public raw process, socket, scope, port, or launch-descriptor control.
- Automatic retries of state-changing UI operations.
- Campaign or cloud orchestration before the single-run engine is stable.
