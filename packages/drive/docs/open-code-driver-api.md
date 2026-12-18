# OpenCode Driver API

This document is the reference for the released v3 API: script-only CLI, hosts,
`act`, environment operations, LLM and tool simulation, recordings, and
`replay-v1`. For architecture and ownership, see
[OpenCode Driver Architecture](./open-code-driver-architecture.md).

## CLI

The CLI has three commands. No live-instance commands or command flags exist.

```sh
opencode-drive run <script.ts> [--export <list>]
opencode-drive check <script.ts>
opencode-drive script init <file.ts>
```

- **`run`** resolves and type-checks the script module against Drive's bundled
  script contract (`Effect<unknown, unknown, never>`), bundles it (leaving
  `opencode-drive` and `effect` external), and executes the default export in
  an isolated Bun process with inherited stdio. It accepts exactly one module
  path and rejects `--command.*`, flags other than `--export`, and arguments
  after `--`. Exit status is the script's status. `--export` is `run`'s only
  flag: a comma-separated list of `replay`, `video`, or `replay,video`
  (any order, duplicates ignored), or `none` for nothing; unknown values fail
  with a clear error. No flag exports nothing: no replay archive and no MP4s.
  There is no environment variable for exports. `--export replay` implies
  video: it records every surface host (`tui()` and `gui()`), bundles each MP4
  under `videos/<hostId>.mp4` in the replay zip, removes the temporary MP4
  after bundling, and prints only `replay: <absolute path to .replay.zip>`.
  `--export video` records every `tui()` and `gui()` host and prints one
  `recording: <absolute path to .mp4>` per standalone video;
  `--export replay,video` prints both and keeps the standalone MP4s. `run`
  prints exactly one line per written output to stdout and nothing else on
  stdout, even when settlement or startup fails after the file was written.
  Effect logs, script output, child processes, and errors go to stderr;
  programmatic `make`/`useReport` print no export lines. The same archive and
  standalone MP4 paths are on `RunReport.replay` and
  `RunReport.recordings` (`recordings` is empty for `--export replay` alone). `SIGINT`/`SIGTERM` interrupt the program and run
  Effect finalizers, stopping spawned OpenCode, TUI and Rune processes and
  removing temp directories. Unexpected server, TUI and Rune exit errors include
  the tail of that child's stderr log.
- **`check`** type-checks a script without running it, using the launching
  installation's Drive API, Effect, Bun declarations, and `tsgo`. It does not
  modify the script's directory.
- **`script init`** writes a canonical `OpenCodeDriver.use` starter with
  hosts, creating parent directories and refusing to overwrite an existing
  file.

## `OpenCodeDriver.use`

```ts
import { Effect } from "effect"
import { Llm, OpenCodeDriver, llm, tui } from "opencode-drive"

export default OpenCodeDriver.use(
  {
    project: { git: true, files: { "src/value.ts": "export const value = 1\n" } },
    hosts: {
      alice: tui({ viewport: { cols: 118, rows: 34 } }),
      llm: llm(),
    },
  },
  (ctx) =>
    Effect.gen(function* () {
      yield* ctx.hosts.llm.queue(Llm.text("The value is 1."))
      yield* ctx.hosts.alice.submit("Read src/value.ts")
      yield* ctx.hosts.alice.waitFor("The value is 1.")
    }),
)
```

The option and program signatures for hosts mode are:

```ts
OpenCodeDriver.use<const HS extends Hosts, A, E, R, Net extends boolean = false>(
  options: HostsOptions<HS, Net>,
  program: (ctx: HostsContext<HS, Net>) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E | HostsError | HostsSettleError, R>
```

`OpenCodeDriver.use` owns the lifecycle: it prepares the isolated project,
creates the instance, starts the `"server"` automatically, attaches dynamic
tools, starts all `open: "auto"` hosts in declaration order, races the program
against backend/host failure, validates settlement, stops hosts, exports
selected recordings and replay, and releases the scope. A settlement failure
fails the program; when both the program and settlement fail, both causes are
preserved. Settlement failures include unanswered normal LLM requests, unsettled
foreground static tool calls (detached background shells are excluded and
interrupted at shutdown), unsettled dynamic tool invocations, and failed
recording exports.

### `HostsOptions`

| Option | Meaning |
| --- | --- |
| `hosts` (required) | Record of host id → host builder result. Reserved ids `"env"` and `"server"` are rejected at type and runtime. Ids must be 1–64 letters, numbers, dots, underscores, or dashes starting with a letter or number. |
| `project` | `{ name?, files?, git? }`. `name` defaults to `"files"`, shown by OpenCode as `~/<name>`. `files` seeds the project. `git: true` commits the full pre-launch state with fixed identity and timestamps and refuses to replace existing Git metadata. |
| `config` | Semantic OpenCode config object (`OpenCodeConfig`), deeply merged over fixture `.opencode/opencode.jsonc`. |
| `tuiConfig` | Current V2 CLI config object (`OpenCodeTuiConfig`), deeply merged over fixture `.opencode/cli.json`. |
| `setup` | `({ fs, config, tuiConfig }) => Effect<void>`; runs after host `prepare` hooks and before config JSON is written. Static `tool()` hosts append their plugin configuration after `setup`, so their plugin is last. |
| `opencode` | Target: `{ dev?: string; command?: ReadonlyArray<string>; env?: Record<string, string>; compatibility?: "preferred" \| "required" }`. No CLI flag or ambient environment variable selects the target; with neither `dev` nor `command`, Drive runs `opencode2`. |
| `network` | `boolean`. Routes launched TUIs through the chaos proxy and exposes `ctx.network` (typed only when `true`). |
| `llm` | `{ requestTimeout?: number; settlementTimeout?: number }` defaults (both 30,000 ms); the `llm()` host's own options override these. |
| `keepArtifacts` | Keeps the isolated artifact directory after the scope closes. Default `false` (removes it). |
| `recorder` | Overrides the `StepRecorder`. Supplying one disables the default replay recorder. |

There is no `replay` or per-host `recording` script option. Exports are
CLI-only for scripts: `OpenCodeDriver.use(options, program)` takes no runner
options and the CLI supplies `--export` to the runner. Programmatic
`OpenCodeDriver.make` takes `export?: ReadonlyArray<"replay" | "video">` on
its options object (default none), and `OpenCodeDriver.useReport` accepts the
same runner options as an optional argument after `program`.

Only one `llm()` host may be declared. Auto hosts start in declaration order
after the server and dynamic tools are ready.

### `HostsContext`

```ts
interface HostsContext<HS extends Hosts, Net extends boolean = false> {
  act: Act<HS>
  hosts: { [K in keyof HS]: HelpersOf<HS[K]> & QueriesOf<HS[K]> }
  opencode: OpenCode // generated @opencode/client SDK
  environment: Readonly<Record<string, string>>
  directory: string // isolated project directory
  artifacts: string // isolated artifact root
  fs: ProjectFileSystem // Effect-based writes inside the project
  // network: { connections(): Effect<number, OpenCodeDriverError> } // when Net is true
}
```

`Context<HS, Net>` is an exported alias for `HostsContext<HS, Net>`.

`OpenCodeDriver.useReport(options, program, runnerOptions?)` has the same
lifecycle and returns `{ value, report }` where `report` is a schema-decoded
`RunReport`. `OpenCodeDriver.make(options)` accepts
`export?: ReadonlyArray<"replay" | "video">` and requires `Scope.Scope`; it
returns `HostsDriver<HS, Net>`
(`HostsContext<HS, Net> & { settle(): Effect<RunReport, HostsSettleError> }`),
fails with `HostsError`, and the program must call `settle()` before leaving
its scope. `settle()` is terminal and idempotent. The replay recorder only
records when `"replay"` is in `export`; a custom `recorder` still overrides it.
Videos record when `"video"` is in `export`.

### `RunReport`

```ts
const RunReport = Schema.Struct({
  artifacts: AbsolutePath,
  retained: Schema.Boolean,
  recordings: Schema.Array(AbsolutePath),
  compatibility: Schema.Array(EndpointCompatibility),
  replay: Schema.optionalKey(AbsolutePath),
})
```

`AbsolutePath` is a branded string validated as a fully rooted POSIX or Windows
path without NUL bytes. `decodeAbsolutePath` and `decodeRunReport` validate
unknown values. `recordings` holds one standalone MP4 per recorded TUI or GUI
host (empty unless `video` is exported), including hosts stopped mid-run;
`--export replay` alone keeps videos inside the archive and leaves this empty.
`replay` is the absolute path to the `replay-<runId>.replay.zip` archive when
replay was exported with the default recorder.

## Hosts

```ts
interface Host<Instance, Ops extends OpMap, Queries, Helpers,
              Open extends "auto" | "manual" = "auto", E = never> {
  kind: string
  surface?: "terminal" | "image"
  open: Open
  meta?: Record<string, unknown>
  lifecycle: boolean
  backgroundOps?: ReadonlyArray<string>
  prepare?(ctx: PrepareContext): Effect<void>
  start(ctx: HostContext): Effect<Instance, HostError, Scope.Scope>
  act<K extends keyof Ops & string>(i: Instance, op: K, args: Ops[K]["args"]): Effect<Ops[K]["reply"], E>
  observe?(i: Instance): Effect<Observation, unknown>
  stop(i: Instance): Effect<void>
  queries(i: Instance, ctx: QueryContext): Queries
  helpers(act: BoundAct<Ops, E>): Helpers
}
```

`OpMap` entries map each op to `{ args?: unknown; reply: unknown }`.
Parameterless ops omit `args`, and callers may not pass `args` for them.
`backgroundOps` lists ops the host records itself with `reserve`/`complete`;
those bypass the foreground act lock. `HostError` is a tagged error with fields
`host`, `reason` (`"not-open" | "unknown-op" | "not-lifecycle" | "already-open" | "start-failed"`),
and `message`.

Hosts keep a per-host instance. Acts and queries on a host that is not open fail
with `HostError { reason: "not-open" }`. A stopped manual host can be started
again; auto hosts cannot be started by `env`. `HostContext` provides
`hostId`, the shared `instance`, a per-host `directory` under
`<artifacts>/hosts/<id>/`, compatibility policy, the LLM controller, the step
recorder, the selected `exports`, and the optional `reportCompatibility`,
`addRecording`, and `reportUnexpectedExit` hooks.

### `tui(options?)`

```ts
interface TuiHostOptions {
  viewport?: { cols: number; rows: number }
  keypressOverlay?: boolean
  pointerOverlay?: boolean | PointerOverlayOptions
  open?: "auto" | "manual"
}
```

Kind `"opencode-tui"`, surface `"terminal"`, lifecycle client host. The
`open` literal is preserved: `tui({ open: "manual" })` returns a manual host.

Ops (`hosts.<id>` helpers in parentheses call `act` with the same payload):

| Op | Args | Helper | Reply |
| --- | --- | --- | --- |
| `type` | `{ text: string }` | `type(text)` | `void` |
| `press` | `{ key: string; modifiers?: KeyModifiers }` | `press(key, modifiers?)` | `void` |
| `enter` | none | `enter()` | `void` |
| `arrow` | `{ direction: "up" \| "down" \| "left" \| "right" }` | `arrow(direction)` | `void` |
| `focus` | `{ target: number \| Element }` | `focus(target)` | `void` |
| `click` | `{ target: number \| Element \| SemanticNode; position?: { x, y } }` | `click(target, position?)` | `void` |
| `mouse` | `MouseParams` | `mouse(params)` | `void` |
| `resize` | `{ cols: number; rows: number }` | `resize(size)` | `void` |
| `submit` | `{ text: string }` | `submit(text)` | `void` |

`KeyModifiers` is `{ ctrl?, shift?, meta?, super?, hyper? }`. `MouseParams`
is a union of `{ action: "move", x, y, modifiers? }`,
`{ action: "down" | "up", x, y, button?: "left" | "middle" | "right", modifiers? }`,
and `{ action: "scroll", x, y, direction: "up" | "down" | "left" | "right", modifiers? }`.
`Mouse` modifiers are `{ shift?, alt?, ctrl? }`. Coordinates are zero-based
absolute terminal cells; click `position` is target-relative.

Numeric `focus`/`click` targets resolve with one `ui.state()` lookup and
fail `UiWaitTimeoutError` if the element is absent; waiting belongs in queries.
`Element` targets are sent using their `num` and geometry; `SemanticNode`
clicks require the `ui.click.semantic` capability and include
`{ id, instance?, element }`. Replay steps keep the numeric `target` and add
a `resolved` element identity (`{ id, role?, label? }`) from the state lookup
and matching semantic node, so action keys stay stable when element numbers
shift.

Queries:

| Query | Returns / behavior |
| --- | --- |
| `waitFor(target, options?)` | Polls until `target` (text, predicate, or Effect predicate) matches. `WaitOptions`: `timeout` (default 5000 ms), `interval` (default 50 ms). Records `waitFor <target>` on success. |
| `getElement(target, options?)` | Polls for one element by number, id, or `ElementQuery` `{ id?, num?, focusable?, focused?, clickable?, editor? }`; fails `UiElementAmbiguousError` when ambiguous. |
| `getNode(target, options?)` | Polls for one exact node by id string or `SemanticQuery` (`Partial<SemanticNode>`); fails `UiNodeAmbiguousError` when ambiguous. |
| `state()` | `Frontend.State` (focused info, elements). |
| `snapshot()` | `opencode-ui-snapshot-v1` semantic tree. |
| `matches(text)` | `boolean` for current screen text. |
| `capture()` | Raw terminal frame (`Terminal.CapturedFrame`). |
| `screenshot(name?)` | Captures, renders a PNG into the media directory, returns its absolute path. |
| `recording` | Always present: `{ mark(label) }`. Without `--export video` or `--export replay`, `mark` is a no-op. Scripts get no `path`, `timeline`, or `finish()`. |

Successful `waitFor`, `getElement`, `getNode`, and `screenshot` call the
recorder's `settled` hook. The wait-start cutoff is captured when the query
begins; on success, the recorder re-observes all live surface hosts, merges
fresh observations over the selected step's previous ones with `settled: true`,
and appends the wait description to `meta.waits`.

`Recording` exposed to scripts is `{ mark(label) }`. With video exported,
`mark` appends a video footer annotation and settlement exports the MP4.
Without video, `mark` is a no-op. Scripts have no `path`, `timeline`, or
`finish()`; read exported paths from `RunReport.recordings` or the CLI stdout.

### `gui(options?)`

```ts
interface GuiHostOptions {
  binary?: string   // built opencode-desktop executable
  checkout?: string // rune-desktop checkout Drive builds; ignored when binary is set
  viewport?: { width: number; height: number } // points; default 1280x800
  scale?: number    // device pixels per point; default 2
  theme?: "dark" | "light" // system appearance; default "dark"
  open?: "auto" | "manual"
  env?: Readonly<Record<string, string>>
  timeout?: number // startup deadline ms, including a checkout build
}
```

Kind `"opencode-desktop"`, surface `"image"`, lifecycle client host. One of
`binary` or `checkout` is required. Same action ops/helpers as `tui`,
including the `focus`/`click` target contract (numeric targets resolve from
one `state()` lookup and fail `UiWaitTimeoutError` if absent; `Element` targets
use their `num` and geometry, and `SemanticNode` clicks require
`ui.click.semantic`). Host metadata records `viewport`, `scale`, and `theme`.
Queries are `TuiBaseQueries` without `capture`, plus
`captureImage(): Effect<Image.CapturedFrame>`. `screenshot` writes Rune's PNG
as is. Coordinates and sizes are logical points; on macOS Cmd is `super`, and
elsewhere Rune maps `ctrl` to the shortcut modifier. When video is exported,
`gui()` asks Rune to record natively through the launch manifest
(`recording: { video, fps: 30 }`) and finishes through `ui.recording.finish`;
older Rune builds without that optional capability still boot and fall back to
screenshot observations in replay. Rune connects with the server credential, gets per-host manifest/logs/
directories under `<artifacts>/hosts/<id>/`, skips onboarding, focuses the
composer before the program starts, and reports endpoint compatibility in the
run report. Unexpected Rune exit fails the run.

### `llm(options?)`

```ts
interface LlmHostOptions {
  requestTimeout?: number      // per backend RPC, ms; default 30,000
  settlementTimeout?: number   // queued/active response settlement allowance, ms; default 30,000
}
```

Kind `"service"`, `open: "auto"`, `lifecycle: false`, no surface. Ops:

| Op | Args | Helper | Reply |
| --- | --- | --- | --- |
| `respond` | `{ call: string; outputs: ReadonlyArray<Llm.Output> }` | `respond(call, outputs)` | `void` |

`respond` is a background op: it streams outside the foreground act lock and
records one background `respond` replay step reserved at answer start and
completed with the actual outputs (including a synthetic `finish("stop")`) and
status `"completed" | "interrupted" | "abandoned"`.

Queries:

- `queue(...outputs)` — declare the next response (non-waiting). One call is
  one response, ordered outputs. A second call queues the next response.
- `send(...outputs)` — wait for the next request and complete its response.
- `serve(handler)` — set the only response mode; handler
  `(request: Backend.OpenedExchange, index: number) => Stream<Llm.Output, LlmControllerError>`.
- `title(handler)` — set the title handler
  `(request, index) => Effect<string, LlmControllerError>` once. Default title
  is `"OpenCode Drive"`. Title requests are recorded as events on the LLM
  host's id, not steps, and do not consume queued responses.
- `calls()` — pending unanswered normal calls:
  `ReadonlyArray<{ call, requestId, request }>`.
- `take(call?)` — wait for the next pending call or a named call id; returns
  `CallInfo`.

Normal requests receive arrival-time call ids `llm#1`, `llm#2`, … in arrival
order. `serve` cannot be mixed with `queue`/`send`: it must be the only
response mode, so `serve` fails after `queue`/`send` and `queue`/`send` fail
after `serve`. Mode/rejection errors are
`LlmModeError`, `LlmControllerError`, `LlmCallError`, or `HostError`.
Settlement fails on any unanswered normal request in every mode, and on
`LlmControllerError`/`LlmSettlementError` (including unused queued responses or
settlement timeout). With no `llm()` host, an internal controller still
attaches to the backend; an incoming normal request fails settlement.

### `tool(nameOrSpec, options?)`

```ts
tool("shell" | "webfetch" | "websearch" | "write", { handle?: HandlerFor<Name> })
tool(dynamicSpec, { handle?: DynamicToolHandler })
```

Kind `"tool"`, `open: "auto"`, `lifecycle: false`, no surface. Static tool
names are `"shell"`, `"webfetch"`, `"websearch"`, `"write"` with canonical
typed inputs/results. A dynamic spec is `Tool.DynamicRegistration`
(`{ name, description, inputSchema, outputSchema?, permission?, options?: { namespace?, codemode? } }`),
whose effective name flattens `options.namespace` with `_`. Duplicate static
names or duplicate dynamic effective names fail setup.

Ops (identical raw shape for static and dynamic):

| Op | Args | Helper |
| --- | --- | --- |
| `progress` | `{ call: string; value }` | `progress(call, value)` |
| `succeed` | `{ call: string; result }` | `succeed(call, result)` |
| `fail` | `{ call: string; error: string }` | `fail(call, error)` |

For static tools, `value` is `string | StaticToolResult<Name>` and `result`
is `StaticToolResult<Name>`. For dynamic tools, `value` is `Tool.Progress`
(JSON metadata record) and `result` is `Tool.Output`
(`{ structured, content }`), sent as the provider-backed `finish`. Only
claimed calls can emit progress/succeed/fail; each call settles once. A late or
already-settled call fails with `ToolControlError` (static, also typed as
`Tool.ControlError`) or `ToolLifecycleError` (dynamic, also typed as
`Tool.LifecycleError`); an unclaimed/unknown call fails with
`HostError { reason: "not-open" }`.

Queries:

- `calls()` — pending unclaimed calls `{ id, input }`.
- `take(call?)` — claim the next or named call; returns
  `{ id, input, awaitCancelled() }`. Here `id` is the model call id
  (`Llm.toolCall.id`). `awaitCancelled()` resolves when OpenCode cancels the
  invocation or the transport disconnects before settlement.

Optional `handle` callbacks run for each call automatically:

- Static handler: `({ id, input, index, progress }) => Effect<Result, Tool.Failure>`;
  `progress(value: string | Result)`.
- Dynamic handler: `({ id, input, progress }) => Effect<Tool.Output, Tool.Failure>`;
  `progress(update: Tool.Progress)`.

Callback actions are recorded as background `progress`/`succeed`/`fail`
steps. Foreground handlers are interrupted when OpenCode interrupts the session,
the transport disconnects, or Drive shuts down; cancelled calls skip terminal
settlement. Multiple tool hosts share one controller; static adapters append
their plugin configuration to `config.plugins` after `setup` (before the
project is written), and dynamic tool hosts attach in one batch. Undeclared
tools keep real OpenCode implementations. Settlement fails on unresolved
foreground static tool calls (detached background shells are excluded) and
unsettled dynamic invocations; it clears dynamic registrations and flushes tool
events.

## `act`

```ts
yield* act({ host: "alice", op: "submit", args: { text: "Hello" } })
yield* act({ host: "alice", op: "enter" })
yield* act({ host: "env", op: "start", args: { host: "bob" } })
```

`Act<HS>` is overloaded per declared host/op from each host's op map plus the
environment ops below. Wrong host, op, missing args, or args on parameterless
ops fail type-checking. The reply type follows the op (`void` for most UI and
environment ops, `number` for `env` `cut`). Errors are the host's tagged error
union (`ErrorOf<HS[K]>`) plus `HostError`; environment errors add
`OpenCodeDriverError`, `LlmControllerError`, `SimulationCompatibilityError`,
and `ReplayStoreError`.

Semantics:

1. `host === "env"` dispatches to the environment; otherwise the named host
   must be open.
2. Foreground acts are serialized under one `Semaphore(1)`; background ops
   (LLM `respond` and tool handle steps) bypass it.
3. Each act is recorded as one step (or reserved/completed in background) and
   returns after the host applied the action. There is no implicit polling;
   queries wait.
4. `UiTimeoutError` (unanswered UI RPC) is surfaced as a run failure even when
   caught. `UiWaitTimeoutError` is catchable.

Hosts call raw endpoint methods inside `act`, not each other's helpers; for
example `submit` is a single recorded step. A failed act still records its step
with `failures`; a caught failure does not make the run fail by itself.

## Environment ops

```ts
type EnvAction<HS> =
  | { host: "env"; op: "start";  args: { host: ManualKeys<HS> | "server" } }
  | { host: "env"; op: "stop";   args: { host: ClientKeys<HS> | "server" } }
  | { host: "env"; op: "restart"; args: { host: "server" } }
  | { host: "env"; op: "network"; args: NetworkConditions }
  | { host: "env"; op: "cut"; args?: never }
  | { host: "env"; op: "heal"; args?: never }
```

`ManualKeys` are `tui`/`gui` hosts with `open: "manual"`. `ClientKeys` are
all `tui`/`gui` hosts. `NetworkConditions` is
`{ latencyMs?: number; jitterMs?: number; blackhole?: boolean; refuseNew?: boolean }`.

| Op | Reply | Behavior |
| --- | --- | --- |
| `start` | `void` | Starts a manual client host (created in the run scope, registered with the recorder) or launches `"server"` after a stop. Refuses non-lifecycle hosts, auto hosts, already-open hosts, and undeclared hosts. |
| `stop` | `void` | Stops an open client host (its recording handle is retained) or kills the server while TUIs remain up showing reconnect state. Refuses non-lifecycle and closed hosts. |
| `restart` | `void` | `stop` then `start` of `"server"`. |
| `network` | `void` | Calls `network.set(conditions)`; replaces the whole condition state, omitted fields reset. Requires `network: true`. |
| `cut` | `number` | Calls `network.killConnections()` and returns how many connections dropped. Requires `network: true`. |
| `heal` | `void` | Clears conditions; buffered bytes flush. Requires `network: true`. |

The `"server"` is started automatically before the program runs;
`start`/`stop`/`restart` on `"server"` control later generations and allow
acting on TUIs while the server is down. The typed context exposes
`network.connections()` only when `network: true`. Chaos ops without
`network: true` fail with `OpenCodeDriverError`. Stopping the server mid-stream
detaches the served LLM answer (recorded status `"abandoned"`); starting the
server again re-attaches the LLM stub.

## LLM outputs

`Llm` (from `opencode-drive`) is a pure data module of Effect Schemas:

```ts
export const StreamOptions = Schema.Struct({
  delay: Schema.optionalKey(NonNegativeMilliseconds),
  chunkSize: Schema.optionalKey(PositiveInteger),
})

export const Text = Schema.Struct({
  type: Schema.Literal("text"),
  text: Schema.String,
  options: Schema.optionalKey(StreamOptions),
})
// Reasoning has the same shape with type "reasoning".
// Pause: { type: "pause", milliseconds }
// ToolCall: { type: "toolCall", index, id, name, input, options? }
// Raw: { type: "raw", chunk }
// Finish: { type: "finish", reason?: "stop" | "tool-calls" | "length" | "content-filter" }
// Disconnect: { type: "disconnect" }
export const Output = Schema.Union([Text, Reasoning, Pause, ToolCall, Raw, Finish, Disconnect])
```

Constructors: `Llm.text(text, options?)`, `Llm.reasoning(text, options?)`,
`Llm.pause(milliseconds)`, `Llm.toolCall({ index, id, name, input }, options?)`,
`Llm.raw(chunk)`, `Llm.finish(reason?)`, `Llm.disconnect()`. Raw values with
the same schema remain accepted.

`text` and `reasoning` stream in randomized chunks: default 2 ms delay and
target chunk size 15, varied by ±5 per chunk. `toolCall` is atomic without
options and streams provider-neutral partial JSON input with options. A response
with no terminal event receives `finish("stop")`.

## Project DSL

Applied in order by `OpenCodeProject.make`:

1. `project.name` renames the isolated project directory (default `files`;
   reserved names `drive`, `home`, `hosts`, `logs`, `script-runtime`).
   `project.files` writes files, rejecting duplicate destinations, file/directory
   conflicts, absolute paths, `..` escapes, symlinks, and `.git` writes.
   `project.git: true` refuses to replace existing Git metadata.
2. Configured project fixture `.opencode/opencode.jsonc` and
   `.opencode/cli.json` are read as JSONC.
3. `config` and `tuiConfig` are deeply merged: plain objects merge recursively;
   arrays and scalars replace.
4. Each host's `prepare({ config, hostId })` runs in declaration order.
5. `setup({ fs, config, tuiConfig })` runs.
6. Static `tool()` hosts append their plugin configuration to
   `config.plugins` after `setup`, so their plugin is last.
7. Both configs are written as formatted JSON. With `project.git: true`, an
   initial commit is created with fixed author/committer identity and timestamp.

`fs.writeFile(path, contents)` accepts a string or `Uint8Array`, is
relative to `directory`, creates parent directories, and fails with
`FileSystemError` on invalid paths (absolute, escaping, symlink, directory, or
Git-metadata paths when the project is a repository) or I/O errors. `Setup`
must return an Effect. `OPENCODE_CONFIG_DIR` points at the project's
`.opencode`, so `cli.json` is the fixture's global terminal configuration.
Legacy `tui.jsonc` is not written.

## Recording

Videos are a CLI-only export choice: `opencode-drive run ./drive.ts --export video`
(programmatically `export: ["video"]`) records every `tui()` and `gui()`
host that can record and exports one MP4 per host as
`<media>/recording-<hostId>.mp4`; when the same host records again (for example
after an `env` stop and start), the suffix increments to
`recording-<hostId>-2.mp4`, and so on. `--export replay` implies video: hosts
record too, their MP4s are bundled into the replay zip as
`videos/<hostId>.mp4`, the temporary MP4 is removed when `video` was not also
requested, and no `recording:` line is printed.

- `tui()` hosts record the terminal timeline and export H.264 MP4 with
  `-movflags +faststart` and half-second keyframes (`-g 30` at 60 fps,
  `-g 15` at 30 fps).
- `gui()` hosts use Rune's native video recording. When video is needed, the
  Rune launch manifest written under `<artifacts>/hosts/<id>/drive/` includes
  `recording: { video: <media>/recording-<hostId>.mp4, fps: 30 }`, and Drive
  offers `ui.recording.finish` as an optional capability (required capabilities
  stay limited to `ui.captureImage`, so older Rune builds still connect).
  When Rune negotiates `ui.recording.finish`, its `ui.recording.finish` returns
  `{ path }` with the already-encoded MP4, and the recording is wired into
  `ctx.addRecording`/`settleRecordings` like TUI recordings, so both
  `--export video` and `--export replay` work. If the connected Rune build does
  not advertise `ui.recording.finish`, boot still succeeds and
  `--export replay` falls back to `shots/*.png` screenshot observations for
  that host instead of video.

`tui()` stages how the video looks:

```ts
tui({
  viewport: { cols: 118, rows: 34 },
  keypressOverlay: true,
  pointerOverlay: { leadMs: 180, lingerMs: 700, motionMs: 500, curve: 0.06 },
})
```

- There is no per-host `recording` option. `keypressOverlay` works in
  screenshots and exported videos regardless of `--export`; `pointerOverlay`
  applies only when video is exported and is ignored otherwise.
- `keypressOverlay` renders recent semantic `press`, `enter`, and `arrow`
  inputs as pills in screenshots and exported videos (batched `type` text is
  omitted).
- `pointerOverlay` animates real mouse positions in exported videos when video
  is exported and the endpoint is pointer-capable (`ui.recording.pointer`).
  `true` uses the defaults above. It uses a critically damped Motion spring
  along a bounded arc (capped at 24px; `curve: 0` is straight; held drags are
  straight), arriving exactly at input time. It never sends input or delays
  scripts. Keep the pointer sidecar with the timeline.
- `recording.mark(label)` appends a labelled instant; the exported video burns
  a footer with the current segment label bottom-left and timecode/branding
  bottom-right. An empty label clears it. Only `mark` is exposed to scripts;
  video export happens at settlement.
- `RunReport.recordings` contains every exported MP4, including stopped hosts.

`exportRecording(timelinePath, outputPath, options?)` from
`opencode-drive/recording` returns a `Promise<ExportRecordingResult>`
(`{ frames, durationMs, width, height }`) and accepts:

```ts
interface ExportRecordingOptions {
  fps?: number
  ffmpegPath?: string
  startAtMs?: number
  durationMs?: number
  header?: string | ((atMs: number) => string)
  footer?: boolean | { brand?: string }
  annotations?: ReadonlyArray<{ atMs: number; label: string }>
  clips?: ReadonlyArray<{ fromMs: number; toMs: number; speed?: number; holdMs?: number; label?: string }>
  keypresses?: ReadonlyArray<RecordingKeypress>
  pointerOverlay?: boolean | PointerOverlayOptions
  onProgress?: (percent: number) => void
  signal?: AbortSignal
}
```

`annotations` or `clips` imply the footer unless `footer: false`. Clips crop the
raw composed recording (including pointer approaches just outside a clip) and
concatenate in order; holds freeze terminal pixels and pointer. Visibility
windows are bounded by retained recording time. Captures use the bundled Commit
Mono v1.143 faces at 16px on a fixed 10×20 cell grid; `OPENCODE_DRIVE_FONT` is
a comma-separated list of font files overriding the primary face without
changing symbol fallback or geometry.

## Replay-v1

The `opencode-drive/replay` export publishes the Effect Schemas and types:

```ts
type Replay = {
  format: "replay-v1"
  id: string
  source: {
    tool: string // open producer identifier, e.g. "drive" | "tear"
    version: string
    script?: string; test?: string; seed?: string; token?: string
    schedule?: string; bug?: string; extra?: Json
  }
  hosts: Host[] // { id, kind, process?, surface?, key?, meta? }
  boot: { observe: Record<HostId, Observation>; state?; events?; meta? }
  steps: Step[] // index is position; action: { host, op, args? } | { round: [Action, Action, ...] }
  videos?: Video[] // bundled MP4s, e.g. videos/<hostId>.mp4
  outcome: { status: "pass" | "fail"; failure?; failedStep? }
}
type Observation = {
  screenshot?: string; frame?: string; more?: { series, screenshot }[]
  screenHash?: string; stateHash?: string; snapshot?: Json
  videoAtMs?: number // seek offset into this host's video, clamped >= 0
  settled?: boolean
}
type Video = {
  host?: string; path: string; mime?: string
  tStartNs?: string; durationMs?: number; meta?: Json
}
type Step = {
  action: Action | { round: Action[] }
  label?: string
  observe: Record<HostId, Observation>
  reply?: Json; state?: Json; events?: Event[]; failures?: Json[]
  tStartNs?: string; tEndNs?: string; meta?: Json
}
type Event = { host: string; name: string; tNs?: string; data?: Json }
```

Schema/type exports: `Json`, `Surface`, `Host`, `Source`, `Action`,
`Round`, `StepAction`, `ObservationMore`, `Observation`, `Event`, `Boot`,
`Step`, `Video`, `Outcome`, `Replay`, and `TerminalFrame` (plus
`TerminalColor`/`TerminalSpan`/`TerminalLine`/`TerminalImage`) for
`opencode-terminal-frame-v1` documents under `frames/`. Decode/encode helpers:
`decodeReplay`, `encodeReplay`, `decodeReplaySync`, `encodeReplaySync`,
`decodeTerminalFrameSync`, `encodeTerminalFrameSync`. Hashing (synchronous,
browser-safe, no `node:crypto`): `screenHash`, `imageHash`, `maskScreenText`.

`opencode-drive/replay` is browser-safe and only reads archive bytes:
`readReplay(bytes)` (Effect), `readReplaySync(bytes)`, `decodeReplayArchive`
(alias), `encodeReplayArchive`, `replayArchiveName`, `ReplayArchiveError`,
type `ReplayArchive`, and `ReplayStoreError`.
`opencode-drive/replay/node` adds Node-only pieces: path-reading
`readReplay(pathOrBytes)`/`readReplaySync`/`decodeReplayArchive`,
`ReplayStore` (namespace with `make`), types `ReplayStoreService` and
`StepPatch`, `ReplayRecorder` (namespace with `make`), and types
`FinalizeInput` and `ReplayRecorderOptions`; it also re-exports the schemas,
hashes, and archive byte helpers.

To consume a replay, read the absolute path from `RunReport.replay` (or read
the `.replay.zip` bytes) with `readReplay`/`readReplaySync` from
`opencode-drive/replay/node`, or pass bytes to `opencode-drive/replay`; it
returns `{ replay, files, path?, read(path), readText(path), readFrame(path),
readShot(path), readVideo(path) }`, where every observation's
`frame`/`screenshot` path is relative to the archive root. Reading parses the
zip central directory, so only `replay.json` is inflated eagerly, stored entries
are zero-copy views, and frames inflate on demand; `readFrame` only accepts
`frames/` entries and validates them as `TerminalFrame`, and `readVideo` only
accepts `videos/` entries (zero-copy for STORED MP4s). `decodeReplay` and `decodeReplaySync`
validate a parsed `replay.json` object. `Source.tool` is an open string.
Drive sets `id` to the run artifact directory name and `source` to
`{ tool: "drive", version }`, plus `script` (the resolved script path) when
started with `opencode-drive run`. When replay is exported,
`tuiConfig.animations` defaults to `false` unless the script sets it
explicitly.

A replay is one zip archive, `<media>/replay-<runId>.replay.zip`, where
`<media>` is `<tmp>/opencode-drive/output/<run-id>` unless
`OPENCODE_DRIVE_MEDIA_DIR` is set. A zip central directory lets the viewer
read `replay.json` and individual screenshots without extracting everything,
works in browsers, and PNGs are already compressed; Drive stores non-JSON
entries with zip method STORE and DEFLATE-compresses JSON (`replay.json`,
`frames/*.json`). The archive is written atomically at settlement (also on
failure after recording began) by streaming staged entries into the zip one at
a time, with a per-store namespaced staging folder that is removed afterwards.
Paths inside the zip are exactly the replay-v1 paths:

```text
<media>/replay-<runId>.replay.zip
  replay.json            # DEFLATE (replay-v1, may include videos[])
  frames/<sha256>.json   # { format: "opencode-terminal-frame-v1", ...frame } (DEFLATE)
  videos/<hostId>.mp4    # bundled host videos, H.264 MP4 (STORE)
  shots/<sha256>.<ext>   # PNGs for non-video hosts only (STORE)
```

`--export replay` implies video: every surface host records an MP4 bundled
under `videos/<hostId>.mp4` (streamed into the zip with `ZipPassThrough`,
STORE). When `video` was not also requested, the temporary MP4/timeline are
removed after bundling and only the `replay:` line is printed. Video-backed
hosts omit redundant per-step `shots/*.png`; the schema keeps `screenshot`
optional for non-video hosts and external producers. The recording start time
of each host is recorded on the recorder's monotonic ns clock (same as
`tStartNs`), and every observation computes `videoAtMs` relative to that
host's video start (clamped >= 0), refreshed on `settled()`.

Producer behavior with the default recorder:

- **Registration**: auto hosts register at start; the boot observation is
  captured after all auto hosts register. Manual hosts register on `env`
  `start` and unregister on `env` `stop`; every host id that appeared is listed
  in `hosts`. Each host record has `id`, `kind`, `surface?`, and host-specific
  `meta` (TUI viewport and overlay flags, GUI viewport/scale/theme, tool name).
  Boot observations are recorded with `settled: true`. Video-backed hosts
  carry `videoAtMs` and no `screenshot` (terminal hosts keep `frame` +
  `screenHash`); non-video terminal hosts carry `frame`, `screenHash`, and a
  rendered `screenshot` PNG, while non-video image hosts carry `screenshot`,
  `screenHash`, and `snapshot` when available.
- **Foreground steps**: one per `act`. The step slot records
  `{ host, op, args }` (omitting `args` when absent) and `tStartNs` before the
  act runs, so steps stay in start order even if the act triggers background
  steps; numeric `focus`/`click` args include the resolved element identity
  alongside the numeric index; after the act it records monotonic nanosecond
  `tEndNs` since run start, `failures` if the act fails, and `events` emitted
  during the act. Then it observes every live surface host with
  `settled: false`, writes terminal frames to `frames/`, adds `videoAtMs` for
  video-backed hosts, and defers PNG rendering until the step's final
  observation is known (video-backed hosts never render `shots/*.png`).
- **Settling**: a query captures its wait-start cutoff when the wait begins.
  `settled(description)` re-observes all live surface hosts, merges the fresh
  observations over the selected step's previous ones (fresh ones carry
  `settled: true` when capture succeeds and refresh `videoAtMs`), appends the
  description to `meta.waits`, and renders the pending final PNG (non-video
  hosts) when the next step starts or at finalize. A wait's eligible scope is the latest foreground step started
  before the cutoff plus any background steps started since it, or background
  steps alone when no foreground step precedes the cutoff. It selects the newest
  unsettled completed step, then the newest unsettled in-flight step, then the
  latest step in scope when no unsettled step remains; foreground steps started
  after the wait began are never settled by it. Before the first step,
  descriptions go to `boot.meta.waits` and boot is re-observed.
- **Background steps**: `reserve(action)` appends a step with no observations
  and a start time; `complete(handle, { args?, status?, error?, meta? })` fills
  the action args (for example LLM outputs), status/meta, observations, end
  time, and `failures` when `error` is set. LLM `respond` steps are reserved
  when an answer starts and completed with outputs, `meta.status`
  (`completed | interrupted | abandoned`), and `meta.requestId`. Tool handle
  callbacks reserve/complete `progress`/`succeed`/`fail` steps.
- **Events**: title requests record
  `{ host: <llm host id>, name: "title", data: { requestId, title } }`. Events
  emitted during a foreground act attach to that step; otherwise they attach to
  the latest foreground step, or boot before any foreground step.
- **Failure and outcome**: an uncaught failure that matches a recorded failing
  step sets `outcome.failedStep` to the last matching step and records
  `outcome.failure`. A caught step failure leaves the step's `failures` but can
  end in `outcome.status: "pass"`. Failures outside any act fail the run without
  a `failedStep`. Finalization is idempotent and also runs on startup failure
  after the recorder is created and on the scope finalizer for
  `OpenCodeDriver.make`.
- **Content addressing**: frame JSON, shots, and rendered screenshots are stored
  under SHA-256 of their bytes; identical frames/shots are written once and
  shared across steps.
- **Hashing**: terminal `screenHash` is `sha256:` over normalized styled spans
  (text, RGB fg/bg, attributes), trailing blank cells trimmed, after masking:
  spinner glyphs (`⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏▪▫⋯`), the 8-cell `[■⬝]` activity bar followed by
  `" esc interrupt"` at line start (style normalized), composer suggestions after
  `Ask anything… "` and `Run a command… "` (complete quoted suggestions mask across styled spans; truncated hints stay bounded to the starting style), the devtools
  `Server … ○/⦿/● UI` status item, startup overlay lines
  (`Finishing startup…`/`Loading plugins…`), ISO timestamps, compound
  (`1m 2s`) and simple (`12ms`, `3s`, `1m`) durations, clock times,
  `ses_/msg_/call_/prt_/per_` ids, `inv_\d+`, and `tool_\d+`. Image hosts use
  `imageHash(png)`.
- **Replay tree**: replays are step/action-keyed tree leaves. The replay tree
  viewer (a separate consumer; Drive only writes the format) groups roots by
  host signature and keys child nodes by `sha(parentId + actionKey + stateKey)`,
  where `stateKey` hashes the keyed hosts' `screenHash`/`stateHash` (steps whose
  observations are all unsettled share the fixed key `"unsettled"`). Same action
  reaching different screens yields sibling nodes marked divergent with the
  differing hosts named; streaming pacing is dropped from the semantic action
  key.

Write a replay with `--export replay` (or `--export replay,video`, or
programmatically `export: ["replay"]`); without it, or when supplying a custom
`recorder`, `RunReport.replay` is unset and no replay archive is written.
`--export replay` alone records video for the archive, removes the temporary
MP4 after bundling, leaves `RunReport.recordings` empty, and prints only the
`replay:` line; `--export replay,video` also keeps the standalone MP4s and
prints `recording:` lines.

## Errors

Concrete tagged errors are exported as named exports of `opencode-drive` and
members of its `Errors` namespace (`ReplayStoreError` and
`ReplayArchiveError` are also exported from `opencode-drive/replay`). The
`OpenCodeDriver` namespace re-exports every error below. Error tags use the
class name without a prefix; the tool errors are also available on the `Tool`
namespace as `Tool.Failure`, `Tool.ControlError`, and `Tool.LifecycleError`.

- `HostError` — `host`, `reason`, `message`.
- `OpenCodeDriverError` — `operation`, `message` (driver/CLI/recording/network
  failures).
- `RuneLaunchError` — Rune command/build/startup failure.
- `UiPredicateError`, `UiWaitOptionsError`, `UiPressError`,
  `UiScreenshotError`, `UiCapabilityError`, `UiElementAmbiguousError`,
  `UiNodeAmbiguousError` — UI contract errors.
- `UiWaitTimeoutError` — a wait deadline or immediate missing click/focus
  target; catchable. Carries operation, milliseconds, message, and best-effort
  terminal `frame` for terminal waits when a bounded capture succeeds.
- `UiTimeoutError` — an unanswered UI RPC; run-fatal even if caught.
- `SimulationRequestError`, `SimulationCompatibilityError`,
  `SimulationConnectionError` — protocol/connection errors.
- `LlmCallError`, `LlmControllerError`, `LlmModeError`, `LlmSettlementError`
  — LLM host errors; `LlmModeError` covers invalid mode mixing/settling.
- `ToolFailure`, `ToolControlError`, `ToolLifecycleError` — tool callback
  failure and static/dynamic control errors; aliased as `Tool.Failure`,
  `Tool.ControlError`, and `Tool.LifecycleError`.
- `FileSystemError` — invalid project writes.
- `ReplayStoreError` — replay storage/finalization failures; also exported
  from `opencode-drive/replay` and `opencode-drive/replay/node`.
- `ReplayArchiveError` — reading or validating a `.replay.zip` archive;
  also exported from `opencode-drive/replay`, `Errors`, and the root entry.
- `RpcClientError` — the `effect/rpc` client error.

`decodeAbsolutePath` and `decodeRunReport` are schema decoding helpers for
report/path values.

## Public entry points

- `opencode-drive`: namespaces `OpenCodeDriver`, `Llm`, `Effect`, `Tool`,
  `Errors`; host builders `tui`, `gui`, `llm`, `tool`; `noopRecorder`;
  `HostError`; protocol namespaces `Frontend`, `Image`, `Terminal`; the named
  error classes (all `Errors` members); and the host/option/report type exports.
- `opencode-drive/driver`: named host builders `gui`, `llm`, `tool`, `tui`,
  every error class in `Errors`, `RunReport`/path helpers, and option,
  context, and report types.
- `opencode-drive/llm`: pure LLM output schemas and constructors.
- `opencode-drive/recording`: timeline decode, marks, keypresses, pointers,
  rendering, clips/annotations, `replayRecording`, `encodeFrames`, `joinFrames`,
  and `exportRecording`.
- `opencode-drive/replay`: browser-safe `replay-v1` schemas (including
  `TerminalFrame`), decoding, hashing, and lazy zip byte reader/writer.
- `opencode-drive/replay/node`: Node-only path archive reader, `ReplayStore`,
  `ReplayRecorder`, and PNG rendering.
- `opencode-drive/client`: canonical simulation protocol schemas re-exported
  from the protocol copy, `SimulationProtocol`, and the legacy default port
  constants `defaultPort` (40900) and `defaultBackendPort` (40950).
- `opencode-drive/frame`: renderer-neutral cell geometry, `TextStyle`, and
  block glyph primitives.

The legacy `defineScript` and `opencode-drive/script` entry point are removed.
