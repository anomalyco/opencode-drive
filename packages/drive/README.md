# opencode-drive

OpenCode Drive launches an isolated OpenCode instance and drives its terminal TUI
or the Rune desktop, its simulated LLM, and its simulated tools from a single
TypeScript script. Exports are CLI-only and opt-in: `run --export replay`,
`run --export video`, or `run --export replay,video`. Without `--export`,
nothing is exported (no replay archive and no MP4s).

v3 is **script-only**: there is no live-instance CLI and no `defineScript`.
Scripts are default-exported `OpenCodeDriver.use` Effects that declare
Tear-style hosts up front and drive them with typed helpers, queries, and one
raw `act({ host, op, args })` action.

## Requirements

OpenCode Drive requires [Bun](https://bun.sh/) 1.3.14 or newer. MP4
recording export (`--export video` and `--export replay`, for both TUI and Rune
native GUI recordings) also requires `ffmpeg` on `PATH`. Repository
development, CI, and releases use Bun 1.4.2.

Effect programs must use `effect@4.0.1`, Drive's exact peer dependency. The
exact `@opencode/client` version is pinned in [`package.json`](package.json),
which also selects its matching protocol and schema packages.

Drive does not download or pin an OpenCode executable: it runs `opencode2` from
`PATH` unless the script's `opencode` option selects a checkout with `dev` or
an explicit command with `command`. Launch targets come only from script
options: there are no `--dev`/`--gui` flags and ambient
`OPENCODE_DRIVE_DEV`, `OPENCODE_DRIVE_GUI`, and `OPENCODE_DRIVE_RUNE`
variables are ignored. Drive prefers
`simulation.handshake` and reports explicit legacy fallback. Set
`opencode.compatibility` to `"required"` when protocol skew must fail before
the program runs.

Install dependencies with:

```sh
bun install
```

## Skill

```sh
npx skills add anomalyco/opencode-drive --agent opencode --skill opencode-drive
```

## Quick start

Write `drive.ts` as a default-exported, fully provided Effect. Declare the
hosts the script will drive, then use their typed helpers and queries:

```ts
// drive.ts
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
  ({ hosts }) =>
    Effect.gen(function* () {
      yield* hosts.llm.queue(Llm.text("The value is 1."))
      yield* hosts.alice.submit("Read src/value.ts")
      yield* hosts.alice.waitFor("The value is 1.")
      yield* hosts.alice.screenshot("result")
    }),
)
```

```sh
opencode-drive run ./drive.ts
opencode-drive run ./drive.ts --export replay,video
```

`run` type-checks the module contract, compiles the script and its local
imports, executes the default export in an isolated Bun process, and exits with
its status. Its only flag is `--export <list>`: `replay`, `video`,
`replay,video` (comma-separated in any order), or `none` for nothing; unknown
values fail with a clear error. No `--command.*` and no arguments after `--`.
When the run finishes, `run` prints one line per written export on stdout and
nothing else on stdout:

```text
recording: <absolute path to .mp4>
replay: <absolute path to .replay.zip>
```

There is one `recording:` line per standalone MP4 (`--export video`) and one
`replay:` line per written replay zip, even when settlement or startup fails
after the file was written. `--export replay` alone implies video for the
archive but prints only its `replay:` line and removes the temporary MP4 after
bundling; `--export replay,video` prints both and keeps the standalone MP4s.
The same paths are on `RunReport.replay` and `RunReport.recordings`
(`recordings` is empty when only `replay` was requested). All other output goes to stderr: Effect logs, script
`console.log` output, and child processes. Programmatic
`OpenCodeDriver.make`/`useReport` never print export lines. There is no
environment variable for exports. `SIGINT` and `SIGTERM` interrupt the run,
wait for Effect finalizers to stop OpenCode, TUI and Rune processes, and remove
temp directories before exiting; an unexpected server, TUI or Rune exit error
includes the tail of that child's stderr log.

Create a starter and type-check scripts with:

```sh
opencode-drive script init ./drive.ts
opencode-drive check ./drive.ts
```

`script init` writes an `OpenCodeDriver.use` starter and refuses to overwrite
an existing file. `check` resolves Drive's API, Effect, Bun declarations, and
`tsgo` from the launching installation without modifying the script's
directory.

## Scripts, hosts, and `act`

`OpenCodeDriver.use(options, program)` is the normal lifecycle boundary. It
creates the isolated project, starts the server, attaches the simulated LLM and
tools, starts every `open: "auto"` host, races the program against backend or
host failure, settles queued LLM answers and tool calls, closes hosts, exports
selected videos and replay, and finalizes the replay. It removes the artifact directory unless
`keepArtifacts: true` is set. `hosts` is required and cannot use the reserved
ids `"env"` or `"server"`.

```ts
import { Effect } from "effect"
import { Llm, OpenCodeDriver, llm, tui } from "opencode-drive"

export default OpenCodeDriver.use(
  {
    hosts: {
      alice: tui({ viewport: { cols: 100, rows: 30 } }),
      bob: tui({ open: "manual" }),
      llm: llm(),
    },
  },
  ({ act, hosts }) =>
    Effect.gen(function* () {
      yield* hosts.llm.queue(Llm.text("Hello from Alice's model."))

      // Helper: calls act({ host: "alice", op: "submit", args: { text } })
      yield* hosts.alice.submit("Read src/value.ts")
      yield* hosts.alice.waitFor("Hello from Alice's model.")

      // Raw act: open the manual host, then press a key on it.
      yield* act({ host: "env", op: "start", args: { host: "bob" } })
      yield* hosts.llm.queue(Llm.text("Hello from Bob's model."))
      yield* act({ host: "bob", op: "submit", args: { text: "Hello from Bob" } })
      yield* hosts.bob.waitFor("Hello from Bob's model.")
      yield* act({ host: "bob", op: "press", args: { key: "escape" } })
    }),
)
```

The program context has:

| Field | What it is |
| --- | --- |
| `act` | Typed raw action dispatcher: `act({ host, op, args })`. Every action goes through it. |
| `hosts` | One entry per declared host, combining action helpers (which call `act`) and queries (which inspect state). |
| `opencode` | Generated `@opencode/client` SDK connected to this run's private service. |
| `environment` | Variables pointing another process at this isolated instance; spread over `process.env`. |
| `directory` | Absolute path of the isolated project. |
| `artifacts` | Absolute path of the run's isolated artifact root. |
| `fs` | `Effect`-returning file writer rooted inside the project. |
| `network` | Only when `network: true`: `connections()` returns the number of live proxied connections. |

### Options

```ts
OpenCodeDriver.use(
  {
    project: {
      name: "value-app", // default "files"; shown as ~/value-app in OpenCode
      git: true,
      files: { "src/value.ts": "export const value = 1\n" },
    },
    config: { autoupdate: false, username: "Drive" },
    tuiConfig: { theme: { name: "opencode", mode: "dark" }, scroll: { speed: 1 } },
    setup: ({ fs, config, tuiConfig }) =>
      Effect.gen(function* () {
        yield* fs.writeFile("src/setup.ts", "export const ready = true\n")
        config.username = "Setup wins"
        tuiConfig.scroll = { speed: 2 }
      }),
    opencode: {
      compatibility: "preferred", // or "required"
      // dev: "/path/to/opencode",        // development checkout
      // command: ["opencode2"],          // explicit executable and args
      // env: { EXTRA_AGENT: "1" },       // extra child environment
    },
    network: true, // enables env network/cut/heal and ctx.network
    llm: { settlementTimeout: 60_000 }, // default timeouts for the LLM host
    keepArtifacts: true, // keep the artifact directory after the run
    hosts: {
      alice: tui({ viewport: { cols: 118, rows: 34 } }),
      llm: llm(),
    },
  },
  program,
)
```

### Reports and settlement

Use `OpenCodeDriver.useReport` when the program also needs the schema-validated
`RunReport`; it returns `{ value, report }`:

```ts
import { Effect } from "effect"
import { OpenCodeDriver, tui } from "opencode-drive"

export default OpenCodeDriver.useReport(
  { hosts: { home: tui() } },
  ({ hosts }) =>
    Effect.gen(function* () {
      yield* hosts.home.screenshot("home")
      return "done"
    }),
).pipe(
  Effect.tap(({ report }) =>
    Effect.log(
      `artifacts=${report.artifacts} replay=${report.replay ?? "disabled"} recordings=${report.recordings.length}`,
    ),
  ),
  Effect.asVoid,
)
```

`RunReport` contains:

- `artifacts`: branded absolute path to the isolated artifact root.
- `retained`: whether `keepArtifacts: true` kept the artifact directory.
- `recordings`: absolute paths of every standalone exported TUI/GUI video (empty unless `video` is exported; `--export replay` alone bundles videos in the archive and leaves this empty), including ones from hosts stopped mid-run.
- `compatibility`: negotiated or legacy `EndpointCompatibility` records for the server and every frontend host.
- `replay`: absolute path to the `replay-<runId>.replay.zip` archive when replay was exported with the default recorder; absent without `replay` export or with a custom `recorder`.

```ts
import { Effect } from "effect"
import { Llm, OpenCodeDriver, llm, tui } from "opencode-drive"

export default Effect.scoped(
  Effect.gen(function* () {
    const driver = yield* OpenCodeDriver.make({
      hosts: { alice: tui(), llm: llm() },
    })
    yield* driver.hosts.llm.queue(Llm.text("Hello from the simulated model."))
    yield* driver.hosts.alice.submit("Hello")
    yield* driver.hosts.alice.waitFor("Hello from the simulated model.")
    const report = yield* driver.settle()
    yield* Effect.log(`replay: ${report.replay}`)
  }),
)
```

`OpenCodeDriver.make` returns the same context plus `settle()`. It requires a
scope, and the program must call `settle()` before leaving that scope.
`settle()` is terminal: it rejects new work, validates queued and pending work,
stops hosts, finishes recordings, and finalizes the replay.

Settlement failures are program failures. Settlement fails when a normal LLM
request is unanswered, when a static tool call remains unsettled, when a
dynamic tool invocation remains unsettled, or when an export fails. An
unexpected host process exit fails the run. Timeout severity is split: `UiWaitTimeoutError` (a wait or immediate numeric-target deadline) is
catchable and safe to branch on; `UiTimeoutError` (an unanswered UI RPC) aborts
the whole run even when caught.

## Hosts

Hosts are declared in `options.hosts`. Host ids use 1–64 letters, numbers,
dots, underscores, or dashes, starting with a letter or number. `"env"` and
`"server"` are reserved. Only one `llm()` host may be declared per run.

| Builder | Kind / surface | Open | Purpose |
| --- | --- | --- | --- |
| `tui(options?)` | `opencode-tui` / `terminal` | `auto` or `manual` | Headless OpenCode TUI with terminal frame observations and video recording when `video` is exported. |
| `gui(options?)` | `opencode-desktop` / `image` | `auto` or `manual` | Rune desktop app; screenshots are Rune's own pixels and coordinates are points. |
| `llm(options?)` | `service` | `auto` | Simulated model provider control; answers stream on background fibers. |
| `tool(nameOrSpec, options?)` | `tool` | `auto` | Static adapter or dynamic tool with a JSON schema; optional `handle` callback. |

A host that is not open fails acts and queries with
`HostError { reason: "not-open" }`. Queries and acts on `llm()` and `tool()`
hosts are available as soon as they start at run start. Only client hosts
(`tui`, `gui`) have lifecycle: `env` `start` accepts manual client hosts or
`"server"`; `env` `stop` accepts any open client host or `"server"`. A
stopped manual host can be started again. Auto hosts cannot be started by
`env`.

### `tui` hosts

`tui(options?)` starts a headless OpenCode TUI connected to the run's server.
Options: `viewport?: { cols, rows }`, `keypressOverlay?: boolean`,
`pointerOverlay?: boolean | PointerOverlayOptions`, `open?: "auto" | "manual"`.
There is no per-host `recording` option.

`hosts.<id>` action helpers call `act`:

| Helper | Raw op and args |
| --- | --- |
| `submit(text)` | `submit { text }` (one step; types text then presses Enter) |
| `type(text)` | `type { text }` |
| `press(key, modifiers?)` | `press { key, modifiers? }` |
| `enter()` | `enter` (parameterless) |
| `arrow(direction)` | `arrow { direction }` |
| `focus(target)` | `focus { target }` |
| `click(target, position?)` | `click { target, position? }` |
| `mouse(params)` | `mouse { action, x, y, button?, direction?, modifiers? }` |
| `resize({ cols, rows })` | `resize { cols, rows }` |

Queries read state and are not recorded as actions:

- `waitFor(textOrPredicate, options?)` polls until a match; default timeout 5000 ms, interval 50 ms.
- `getElement(query, options?)` polls for one interactive element; fails `UiElementAmbiguousError` when ambiguous.
- `getNode(query, options?)` polls for one exact semantic node; fails `UiNodeAmbiguousError` when ambiguous.
- `state()` returns the current renderer element state.
- `snapshot()` returns the versioned semantic tree (`opencode-ui-snapshot-v1`).
- `matches(text)` reports whether text is currently visible.
- `capture()` returns the raw terminal frame as data.
- `screenshot(name?)` captures the current frame, renders it to a PNG, and returns its absolute path.
- `recording` is always available and exposes only `mark(label)`. Without `--export video` or `--export replay`, `mark` is a no-op (replay implies video). Scripts get no `path`, `timeline`, or `finish()`; export happens at settlement.

Successful `waitFor`, `getElement`, `getNode`, and `screenshot` queries mark
the latest eligible step's replay observation as settled (or refresh `boot`
before the first act) and refresh every observed host.

### `gui` hosts

`gui(options?)` launches the Rune desktop app
([`anomalyco/rune-desktop`](https://github.com/anomalyco/rune-desktop))
headless against the run's server. Options: `binary?: string` (a built
`opencode-desktop` executable), `checkout?: string` (a rune-desktop checkout
Drive builds with `cargo build -p opencode-desktop`; ignored when `binary` is
set), `viewport?: { width, height }` (points; default 1280×800),
`scale?: number` (device pixels per point; default 2), `theme?: "dark" | "light"`
(system appearance; default `"dark"`), `open?: "auto" | "manual"`,
`env?: Record<string, string>`, and `timeout?: number` (startup deadline in
milliseconds, including a checkout build; defaults to 120000 for a `binary`
and 900000 for a `checkout` build). One of `binary` or `checkout` is required.

`gui()` accepts the same UI action helpers and raw ops as `tui()`. Numeric
`focus`/`click` targets resolve with one `state()` lookup and fail
`UiWaitTimeoutError` when absent; an `Element` target (`focus` or `click`) or
a `SemanticNode` target (`click`) is sent identity-checked. Its queries
are the same minus `capture`, plus `captureImage()` returning Rune's PNG frame.
`screenshot(name?)` saves that image. Coordinates and sizes (mouse, click
positions, element bounds, resize) are logical points. On macOS the Cmd key is
`super`; elsewhere Rune maps `ctrl` to the shortcut modifier. Rune renders with
Mesa lavapipe on Linux when `VK_ICD_FILENAMES` is unset and needs no GPU or
display. When video is exported, `gui()` asks Rune to record natively through
the launch manifest (`recording: { video, fps: 30 }`) and finishes through
`ui.recording.finish`; if an older Rune build does not advertise that optional
capability it still boots and replay falls back to screenshot observations for
that host. This is the only desktop host; there is no Electron/Playwright
desktop path.

```ts
import { Effect } from "effect"
import { Llm, OpenCodeDriver, gui, llm } from "opencode-drive"

export default OpenCodeDriver.use(
  {
    hosts: {
      desktop: gui({
        binary: "/path/to/opencode-desktop",
        viewport: { width: 1280, height: 800 },
      }),
      llm: llm(),
    },
  },
  ({ hosts }) =>
    Effect.gen(function* () {
      yield* hosts.llm.queue(Llm.text("Hello from Rune"))
      yield* hosts.desktop.submit("Say hello")
      yield* hosts.desktop.waitFor("Hello from Rune")
      yield* hosts.desktop.screenshot("rune-hello")
    }),
)
```

### `llm` hosts

`llm(options?)` attaches the simulated model controller to the run's backend
endpoint and records answers. Options: `requestTimeout?: number` (per backend
RPC, milliseconds) and `settlementTimeout?: number` (time allowed for queued
and active responses to settle, milliseconds). Both default to 30,000 ms.

`hosts.<id>` queries:

- `queue(...outputs)` declares the next model response without waiting. One
  call is one future response; outputs are ordered events within it, and a
  response without a terminal output gets `finish("stop")`.
- `send(...outputs)` waits for the next model request and completes its response.
- `serve(handler)` registers a handler `(request, index) => Stream<Llm.Output>`
  used for every request; it must be the only response mode.
- `title(handler)` customizes background session-title requests. Without it
  titles are `"OpenCode Drive"`. Title requests do not consume queued
  responses and are recorded as replay events, not steps.
- `calls()` lists pending unanswered normal requests as
  `{ call, requestId, request }`.
- `take(call?)` waits for the next pending request or one named call id.

Every normal request gets an arrival-time call id `llm#1`, `llm#2`, … A raw
`act({ host: "llm", op: "respond", args: { call, outputs } })` or the
`hosts.llm.respond(call, outputs)` helper answers a specific pending request.
Answers stream outside the foreground act lock, and the replay records one
background `llm` `respond` step per answer when it starts and completes it with
the outputs actually sent (including a synthetic `finish("stop")`) and status
`completed`, `interrupted`, or `abandoned`.

```ts
import { Effect } from "effect"
import { Llm, OpenCodeDriver, llm, tui } from "opencode-drive"

export default OpenCodeDriver.use(
  { hosts: { alice: tui(), llm: llm() } },
  ({ hosts }) =>
    Effect.gen(function* () {
      yield* hosts.llm.queue(
        Llm.reasoning("Checking the fixture"),
        Llm.pause(20),
        Llm.text("The value is 1.", { delay: 2, chunkSize: 15 }),
      )
      yield* hosts.alice.submit("Read src/value.ts")
      yield* hosts.alice.waitFor("The value is 1.")
    }),
)
```

Answer a specific pending request by arrival id:

```ts
import { Effect } from "effect"
import { Llm, OpenCodeDriver, llm, tui } from "opencode-drive"

export default OpenCodeDriver.use(
  { hosts: { alice: tui(), llm: llm() } },
  ({ hosts }) =>
    Effect.gen(function* () {
      yield* hosts.alice.submit("Read src/value.ts")
      const call = yield* hosts.llm.take()
      yield* hosts.llm.respond(call.call, [
        Llm.text("The value is 1.", { delay: 0, chunkSize: 100 }),
      ])
      yield* hosts.alice.waitFor("The value is 1.")
    }),
)
```

A run with no `llm()` host still attaches an internal controller to the
backend endpoint; settlement fails if a normal LLM request arrives unanswered.
Use `llm: { settlementTimeout }` in the driver options when a scenario
intentionally holds a response open longer than the default.

### `tool` hosts

`tool(nameOrSpec, options?)` declares one intercepted tool. Static names are
`"shell"`, `"webfetch"`, `"websearch"`, and `"write"`, with canonical typed
inputs and results. Dynamic tools take a `Tool.DynamicRegistration`
(`{ name, description, inputSchema, outputSchema?, options?, ... }`). Every
tool host may set `handle` to let Drive run a fixed callback for each call:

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
              return yield* new Tool.Failure({ message: "refused" })
            return { output: "Controlled success\n", exit: 0 }
          }),
      }),
    },
  },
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
      yield* hosts.llm.queue(Llm.text("Compiled successfully."))
      yield* hosts.alice.submit("Compile the project")
      yield* hosts.alice.waitFor("Controlled success")
      yield* hosts.alice.waitFor("Compiled successfully.")
    }),
)
```

Without `handle`, the script controls calls through `hosts.<id>`:

- `calls()` returns pending unclaimed calls as `{ id, input }`.
- `take(call?)` claims the next call or a named call id and returns
  `{ id, input, awaitCancelled() }`. `awaitCancelled` completes if OpenCode
  interrupts the session or the transport disconnects before settlement.
- Raw ops (and helpers `progress(call, value)`, `succeed(call, result)`,
  `fail(call, error)`):
  - `progress { call, value }` replaces the visible tool output; send
    accumulated text when earlier lines should remain visible. Static progress
    accepts `string | StaticToolResult`; dynamic progress takes the JSON
    metadata record `Tool.Progress`.
  - `succeed { call, result }` settles the call. Static result is the canonical
    result type (for `shell`: `{ output, exit?, ... }`); dynamic result is
    `Tool.Output` (`{ structured, content }`), sent as the provider-backed
    `finish`.
  - `fail { call, error }` commits a failed tool result.

```ts
import { Effect } from "effect"
import { Llm, OpenCodeDriver, llm, tool, tui } from "opencode-drive"

export default OpenCodeDriver.use(
  {
    hosts: {
      alice: tui(),
      llm: llm(),
      shell: tool("shell"),
    },
  },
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
      yield* hosts.llm.queue(Llm.text("Compiled successfully."))
      yield* hosts.alice.submit("Compile the project")
      const shell = yield* hosts.shell.take("call_shell")
      yield* hosts.shell.progress(shell.id, `Running ${shell.input.command}\n`)
      yield* hosts.shell.succeed(shell.id, { output: "Controlled success\n", exit: 0 })
      yield* hosts.alice.waitFor("Compiled successfully.")
    }),
)
```

All `tool()` hosts are coordinated through one controller and one dynamic
attachment batch. Static adapters append their OpenCode plugin configuration
to `config.plugins` after `setup` runs (before the configs are written and
committed), and undeclared tools keep their real OpenCode implementations.
Each call may emit progress and then succeed or fail exactly once. Handle
callbacks are recorded as background `progress`/`succeed`/`fail` steps; raw
acts and helpers are foreground steps. Settlement fails if a foreground static tool call remains
unsettled; detached background shells are excluded and interrupted at
shutdown. Settlement also clears dynamic registrations on the server.

Dynamic tools use the current V2 protocol: pass `Tool.Progress` metadata
directly (not a `{ structured, content }` wrapper), and settle with
`Tool.Output` `{ structured, content }`. Dynamic effective names including a
namespace may not collide with the configured static adapters.

```ts
import { Effect } from "effect"
import { Llm, OpenCodeDriver, llm, tool, tui } from "opencode-drive"

const lookup = {
  name: "lookup",
  description: "Look up a value",
  inputSchema: {
    type: "object",
    properties: { query: { type: "string" } },
    required: ["query"],
  },
  options: { codemode: false },
} as const

export default OpenCodeDriver.use(
  {
    hosts: {
      alice: tui(),
      llm: llm(),
      lookup: tool(lookup),
    },
  },
  ({ act, hosts }) =>
    Effect.gen(function* () {
      yield* hosts.llm.queue(
        Llm.toolCall({
          index: 0,
          id: "call_lookup",
          name: "lookup",
          input: { query: "answer" },
        }),
        Llm.finish("tool-calls"),
      )
      yield* hosts.llm.queue(Llm.text("The answer is 42."))
      yield* hosts.alice.submit("Look up the answer")
      const call = yield* hosts.lookup.take("call_lookup")
      yield* act({
        host: "lookup",
        op: "progress",
        args: { call: call.id, value: { phase: "searching", output: "Searching" } },
      })
      yield* act({
        host: "lookup",
        op: "succeed",
        args: {
          call: call.id,
          result: {
            structured: { answer: 42 },
            content: [{ type: "text", text: "42" }],
          },
        },
      })
      yield* hosts.alice.waitFor("The answer is 42.")
    }),
)
```

## Raw `act`

Every action is `{ host, op, args? }`. Ops with no arguments (UI `enter` and
environment `cut`/`heal`) omit `args` entirely; supplying `args` is a type
error.

```ts
yield* act({ host: "alice", op: "submit", args: { text: "Read src/value.ts" } })
yield* act({ host: "alice", op: "press", args: { key: "escape" } })
yield* act({ host: "alice", op: "enter" })
yield* act({ host: "env", op: "stop", args: { host: "bob" } })
yield* act({ host: "env", op: "cut" })
```

- **Types follow the hosts.** `act` is generated from the declared host op maps:
  wrong host, op, or args fail type-checking, and replies follow the op.
- **No implicit waiting.** `act` returns once the host applied the action.
  Waiting is a query (`waitFor`, `getElement`, `getNode`). Numeric `focus`
  and `click` targets use one `state()` lookup and fail
  `UiWaitTimeoutError` when absent; they do not poll.
- **One step per action.** A helper like `submit` is one act, not `type` plus
  `enter`. Hosts call the raw UI endpoint so actions are never double-recorded.
- **Foreground acts are serialized.** One foreground act runs at a time.
  Background answers from the `llm` host and tool handle callbacks stream
  outside that lock; their replay steps are reserved and completed separately.
- **Errors keep their tags.** `act` fails with the host's tagged errors (for
  example `UiPressError`, `UiCapabilityError`, `UiWaitTimeoutError`,
  `ToolControlError`, `ToolLifecycleError`, `LlmCallError`) plus
  `HostError` for unknown/unopened hosts. `Effect.catchTag` works.
- **`HostError` reasons**: `"not-open"`, `"unknown-op"`, `"not-lifecycle"`,
  `"already-open"`, `"start-failed"`.

Ambiguous element queries, semantic capability gaps, and waits are all typed.
`UiTimeoutError` remains run-fatal even when caught. A successful wait records
the wait description in the current replay step's `meta.waits`.

## Environment operations

`env` is the built-in host for host lifecycle and system-wide conditions. It
is not declared in `hosts`. `"server"` is a reserved id usable only in `env`
acts.

| Op | Args | Effect |
| --- | --- | --- |
| `start` | `{ host: <manual tui/gui host> \| "server" }` | Starts a manual client host, or relaunches the server after a stop. Fails on auto hosts and non-client hosts. |
| `stop` | `{ host: <open tui/gui host> \| "server" }` | Stops a client host (its recording is kept for `RunReport.recordings`) or kills the server while TUIs stay up showing their reconnect state. |
| `restart` | `{ host: "server" }` | Stop then start the server. |
| `network` | `{ latencyMs?, jitterMs?, blackhole?, refuseNew? }` | Replaces the chaos proxy conditions; omitted fields reset. Requires `network: true`. |
| `cut` | none | Drops every open proxied connection; reply is the number dropped. Requires `network: true`. |
| `heal` | none | Clears network conditions; buffered blackholed bytes flush. Requires `network: true`. |

```ts
import { Effect } from "effect"
import { Llm, OpenCodeDriver, llm, tui } from "opencode-drive"

export default OpenCodeDriver.use(
  {
    network: true,
    hosts: {
      alice: tui(),
      bob: tui({ open: "manual" }),
      llm: llm(),
    },
  },
  ({ act, hosts }) =>
    Effect.gen(function* () {
      yield* act({ host: "env", op: "start", args: { host: "bob" } })
      yield* hosts.llm.queue(Llm.text("Hi alice"))
      yield* hosts.llm.queue(Llm.text("Hi bob"))
      yield* hosts.alice.submit("Hello from Alice")
      yield* hosts.bob.submit("Hello from Bob")
      yield* hosts.alice.waitFor("Hi alice")
      yield* hosts.bob.waitFor("Hi bob")

      const dropped = yield* act({ host: "env", op: "cut" })
      yield* Effect.log(`dropped ${dropped} connections`)

      yield* act({ host: "env", op: "stop", args: { host: "bob" } })
      yield* act({ host: "env", op: "stop", args: { host: "server" } })
      // TUIs stay up; screenshots show their reconnect/outage state.
      yield* hosts.alice.screenshot("server-down")
      yield* act({ host: "env", op: "start", args: { host: "server" } })
      yield* act({ host: "env", op: "restart", args: { host: "server" } })
    }),
)
```

### Network chaos

Set `network: true` to route every launched TUI and `gui` host through a
controllable chaos TCP proxy (frontends are pinned to `--server` through the
proxy, so reconnects always cross it). The Drive control plane and `opencode`
SDK stay clean; only the frontend's HTTP and SSE traffic degrades.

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
      yield* act({
        host: "env",
        op: "network",
        args: { latencyMs: 400, jitterMs: 200 },
      })
      yield* hosts.alice.submit("How slow is this?")
      yield* hosts.alice.waitFor("Recovered.")
      yield* act({ host: "env", op: "network", args: { blackhole: true } })
      const dropped = yield* act({ host: "env", op: "cut" })
      yield* act({ host: "env", op: "heal" })
      yield* Effect.log(`${yield* network.connections()} connections, dropped ${dropped}`)
    }),
)
```

A quiet blackhole does not raise the TUI's reconnect overlay; that needs a cut
or dropped connection while traffic is pending. Calling network ops without
`network: true` fails with an `OpenCodeDriverError`.

Stopping the server mid-stream abandons the in-flight served reply (a
deliberate detach, recorded with status `abandoned`, not a run failure).
`env` `start` on `"server"` attaches the LLM stub to the replacement service.
Set `OPENCODE_DRIVE_DB` to a file name when both generations must share a
database; relative paths resolve inside the isolated OpenCode data directory.

```sh
OPENCODE_DRIVE_DB=restart.sqlite opencode-drive run ./restart.ts
```

## Deterministic project DSL

The isolated project and configuration are applied in a fixed order:

1. `project.name` (default `files`) names the isolated project directory shown
   as `~/<name>`; `project.files` is written into it. Read the final path from
   `directory` on the context.
2. `.opencode/opencode.jsonc` and `.opencode/cli.json` fixture values are read.
   Declared `config` and `tuiConfig` are deeply merged over them: objects merge
   recursively, arrays and scalar values replace.
3. Host `prepare` hooks run and may mutate the merged config.
4. `setup` runs and may write project files or mutate `config` and
   `tuiConfig`.
5. Static `tool()` hosts append their plugin configuration to
   `config.plugins` after `setup` completes, so `setup`'s plugin changes come
   first and Drive's tool plugin is appended last.
6. Drive writes both configs as stable formatted JSON. With `project.git: true`,
   it creates a repository and commits the complete pre-launch state with fixed
   Git identity and timestamps. If Git metadata already exists,
   `project.git: true` fails instead of replacing it.

`fs.writeFile` is rooted inside the simulated project, creates parent
directories, rejects absolute paths, `..` escapes, symlinks, directories, and
(when the project uses Git: `project.git: true` or existing Git metadata)
`.git` writes.

`tuiConfig` contains current V2 CLI settings under its public option name.
Drive pins `OPENCODE_CONFIG_DIR` to the isolated project's `.opencode`, so
`cli.json` is global terminal configuration for the fixture. Do not write
`tui.jsonc`, or write `cli.json` manually in `setup` instead of mutating
`tuiConfig`; the normalized object is written after setup. When replay is
exported, `tuiConfig.animations` defaults to `false` unless the script sets it
explicitly.

### Simulated model naming

To show a realistic provider and model in screenshots or recordings, rename the
`simulation` provider and add a model under `config.providers.simulation.models`,
then select it with `config.model`:

```ts
OpenCodeDriver.use(
  {
    config: {
      model: "simulation/claude-opus-5-5",
      providers: {
        simulation: {
          name: "Anthropic",
          models: {
            "claude-opus-5-5": {
              name: "Claude Opus 5.5",
              capabilities: { tools: true, input: ["text"], output: ["text"] },
              limit: { context: 128_000, output: 16_000 },
            },
          },
        },
      },
    },
    hosts: { alice: tui() },
  },
  ({ hosts }) => hosts.alice.screenshot("home"),
)
```

Drive's LLM controller answers every model of that provider. Deep merging keeps
the default `gpt-sim-model` available.

## LLM response descriptions

`Llm` is a pure data module of Effect Schemas; `llm()` is the host that
controls responses.

```ts
import { Effect, Stream } from "effect"
import { Llm, OpenCodeDriver, llm, tui } from "opencode-drive"

export default OpenCodeDriver.use(
  { hosts: { alice: tui(), llm: llm() } },
  ({ hosts }) =>
    Effect.gen(function* () {
      yield* hosts.llm.queue(
        Llm.reasoning("Inspecting the file"),
        Llm.pause(20),
        Llm.text("The value is 1.", { delay: 2, chunkSize: 15 }),
        Llm.finish("stop"),
      )
      yield* hosts.alice.submit("What is the value?")
      yield* hosts.alice.waitFor("The value is 1.")
    }),
)
```

```ts
import { Effect, Stream } from "effect"
import { Llm, OpenCodeDriver, llm, tui } from "opencode-drive"

export default OpenCodeDriver.use(
  { hosts: { alice: tui(), llm: llm() } },
  ({ hosts }) =>
    Effect.gen(function* () {
      yield* hosts.llm.serve((_request, index) =>
        Stream.make(Llm.text(`Response ${index + 1}`)),
      )
      yield* hosts.alice.submit("Hello")
      yield* hosts.alice.waitFor("Response 1")
    }),
)
```

Outputs: `Llm.text`, `Llm.reasoning`, `Llm.pause`,
`Llm.toolCall({ index, id, name, input }, options?)`, `Llm.raw(chunk)`,
`Llm.finish(reason?)`, `Llm.disconnect()`. `text` and `reasoning` default to a
2 ms delay and target chunk size 15 characters; pass `{ delay, chunkSize }` to
change pacing. `toolCall` emits atomically when options are omitted, or
streams partial JSON input when given options. Raw schema-compatible values
remain accepted.

Title requests are separate from normal responses: the `llm` host answers
them with `"OpenCode Drive"` by default or a `title(handler)` you register
before the request arrives. Titles are recorded as replay events on the LLM
host.

## Recording TUI and GUI hosts

Videos are selected on the CLI: `opencode-drive run ./drive.ts --export video`
(or `--export replay` / `--export replay,video`) records every `tui()` and
`gui()` host that can record and exports one MP4 per host when settlement
finishes each recording. The file is `<media>/recording-<hostId>.mp4`; if the
same host is recorded again (for example after an `env` stop and start), the
next file is `recording-<hostId>-2.mp4`. `run` prints
`recording: <absolute path>` on stdout for each standalone video.

- `tui()` hosts record the terminal timeline and export H.264 MP4 with
  `-movflags +faststart` and half-second keyframes.
- `gui()` hosts use Rune's native video recording: when video is needed the
  Rune launch manifest includes `recording: { video, fps: 30 }` and Drive offers
  `ui.recording.finish` as an optional capability. When Rune negotiates it,
  `ui.recording.finish` returns `{ path }` with Rune's already-encoded MP4 and
  the recording is wired into `ctx.addRecording`/`settleRecordings` like TUI
  recordings. If an older Rune build does not advertise `ui.recording.finish`,
  it still connects and boots; `--export replay` falls back to
  `shots/*.png` observations for that host.

```ts
import { Effect } from "effect"
import { Llm, OpenCodeDriver, llm, tui } from "opencode-drive"

// Run: opencode-drive run ./drive.ts --export video
export default OpenCodeDriver.use(
  {
    hosts: {
      alice: tui({
        keypressOverlay: true,
        pointerOverlay: { leadMs: 180, lingerMs: 700, motionMs: 500, curve: 0.06 },
        viewport: { cols: 118, rows: 34 },
      }),
      llm: llm(),
    },
  },
  ({ hosts }) =>
    Effect.gen(function* () {
      yield* hosts.llm.queue(Llm.text("The value is 1."))
      yield* hosts.alice.recording.mark("typing a prompt")
      yield* hosts.alice.submit("Read src/value.ts")
      yield* hosts.alice.waitFor("The value is 1.")
      yield* hosts.alice.recording.mark("")
    }),
)
```

- Scripts have no export option: remove `recording: true` from `tui()` and
  `replay: false` from the driver, and `OpenCodeDriver.use` takes no runner
  options. Exports come only from `run --export`; programmatic
  `OpenCodeDriver.make` and `useReport` take `export: ["replay" | "video"]`
  (default none).
- `keypressOverlay: true` briefly renders the latest semantic `press`,
  `enter`, and `arrow` operations as KeyCastr-style pills over screenshots and
  recording frames, including when video is not exported. Batched `type` text
  is deliberately omitted.
- `pointerOverlay` styles exported videos and is ignored when video is not
  exported.
- `pointerOverlay` animates real mouse input with an eased cursor in exported
  videos. A configuration object accepts `leadMs` (180), `lingerMs` (700),
  `motionMs` (500), and `curve` (0.06). Travel arrives exactly at input time
  along a bounded arc; `curve: 0` is straight. When video is exported it
  requires an OpenCode build advertising `ui.recording.pointer`, does not send
  input or delay the script, and reads actual positions from the
  `*.pointers.jsonl` sidecar (keep that sidecar with the terminal recording).
  To exercise hover, send real intermediate `mouse` moves and use state-based
  waits.
- `recording.mark(label)` labels the current instant; marks become burned-in
  footer labels in the exported video (`""` clears). Settlement exports the
  video; only `mark` is available to scripts. Without video (`--export video`
  or `--export replay`), `mark` is a no-op. `RunReport.recordings` includes
  recordings of hosts stopped mid-run.
- `exportRecording(timeline, output, options)` from
  `opencode-drive/recording` accepts `annotations` (labelled raw-timeline
  instants), `clips` (`{ fromMs, toMs, speed?, holdMs?, label? }` segments
  concatenated in order), `footer` (`false` suppresses it; `{ brand }`
  overrides branding), and the same `pointerOverlay` option.
- Captures use the bundled Commit Mono v1.143 faces at 16px with Noto symbol
  fallbacks in a fixed 10×20 cell grid. Set `OPENCODE_DRIVE_FONT` to a
  comma-separated list of font files (for example regular, bold, italic, and
  bold-italic) to override the primary capture font.

## Replay-v1 recordings

Pass `--export replay` (or `--export replay,video`) to write `replay-v1`.
Without it, nothing is written; supplying a custom `recorder` also overrides
the default replay recorder. A replay is one self-contained zip archive:
`<media>/replay-<runId>.replay.zip`, where `<runId>` is the run artifact
directory name (and the replay `id`). Read its absolute path from
`RunReport.replay`; `run` prints `replay: <absolute path>` on stdout.
`--export replay` implies video: every surface host records an MP4 and the
archive bundles it under `videos/<hostId>.mp4`; when `video` was not also
requested, the temporary MP4 (and terminal timeline) are removed after
bundling and no `recording:` line is printed.

```text
<media>/replay-<runId>.replay.zip
  replay.json                   # replay-v1 document (DEFLATE)
  frames/<sha256>.json          # terminal frames: opencode-terminal-frame-v1 (DEFLATE)
  videos/<hostId>.mp4           # bundled host videos, H.264 MP4 (STORE)
  shots/<sha256>.<ext>          # PNGs for non-video hosts only (STORE)
```

A zip has a central directory, so a viewer can read `replay.json` and
individual screenshots/videos without extracting everything; it works in
browsers, and binary entries are already compressed. Drive stores all
non-JSON entries (PNGs and MP4s) uncompressed with zip method STORE and
DEFLATE-compresses JSON (`replay.json`, `frames/*.json`). Paths inside the
archive are `replay.json` at the root, `frames/…`, `videos/…`, and
`shots/…` only for non-video hosts; the change is additive, so
`replay-v1` stays `format: "replay-v1"`. The archive is written
atomically (temporary file + rename) at settlement, including when the run
fails after recording started; the loose staging folder is removed afterwards.
The `opencode-drive/replay` export is browser-safe: it publishes the
schemas/types, decode/encode helpers, `screenHash`/`imageHash`/`maskScreenText`,
`encodeReplayArchive`, and `readReplay(bytes)`/`readReplaySync(bytes)` for
in-memory `.replay.zip` `Uint8Array` bytes (via fflate). Import
`opencode-drive/replay/node` for Node-only pieces: reading a `.replay.zip`
path (`readReplay(pathOrBytes)`/`readReplaySync`), `ReplayStore`,
`ReplayRecorder`, and PNG rendering. Reading uses the zip central directory:
only `replay.json` is inflated eagerly, stored screenshots and videos are zero-copy views,
and frames are inflated on demand; `readFrame(path)` reads only `frames/`
entries and validates them against the exported `TerminalFrame`
(`opencode-terminal-frame-v1`) schema, and `readVideo(path)` reads only
`videos/` entries (zero-copy for STORED MP4s). `Source.tool` is an open string so
other producers can write replay-v1. The archive writer streams entries into
the zip one staged asset at a time and namespaces its staging directory per
store. `decodeReplay` remains the schema decoder for a parsed `replay.json`
object.

The default media root is `<system tmp>/opencode-drive/output`, giving
`<system tmp>/opencode-drive/output/<run-id>` for a run; set
`OPENCODE_DRIVE_MEDIA_DIR` to choose another root (runs still nest under
`<run-id>`). Screenshots and recordings use the same media root.

A replay is one run: a list of hosts, a boot observation, steps, and an
outcome. Each step is one action `{ host, op, args }` plus what every live host
with a surface looked like afterwards.

```jsonc
{
  "format": "replay-v1",
  "id": "run-7f3a",
  "source": { "tool": "drive", "version": "3.0.0", "script": "examples/patch.ts" },
  "hosts": [
    { "id": "alice", "kind": "opencode-tui", "surface": "terminal",
      "meta": { "viewport": { "cols": 118, "rows": 34 },
                "keypressOverlay": false, "pointerOverlay": false } },
    { "id": "llm", "kind": "service" },
    { "id": "bob", "kind": "opencode-tui", "surface": "terminal",
      "meta": { "keypressOverlay": false, "pointerOverlay": false } }
  ],
  "boot": {
    "observe": {
      "alice": {
        "frame": "frames/0c.json",
        "screenHash": "sha256:11…",
        "videoAtMs": 12.5,
        "settled": true
      }
    }
  },
  "steps": [
    {
      "action": { "host": "env", "op": "start", "args": { "host": "bob" } },
      "observe": {
        "alice": { "frame": "frames/1d.json", "screenHash": "sha256:22…", "videoAtMs": 240, "settled": false },
        "bob": { "frame": "frames/1e.json", "screenHash": "sha256:33…", "videoAtMs": 310, "settled": false }
      },
      "tStartNs": "120000000",
      "tEndNs": "180000000"
    }
  ],
  "videos": [
    { "host": "alice", "path": "videos/alice.mp4", "mime": "video/mp4", "tStartNs": "10000000", "durationMs": 2500 }
  ],
  "outcome": { "status": "pass" }
}
```

- **Boot observations**: auto surface hosts are observed before the first step
  with `settled: true`. Video-backed hosts record `videoAtMs` (milliseconds
  offset from that host's video start, clamped to >= 0) and skip `screenshot`;
  terminal hosts keep `frame` and `screenHash`; non-video hosts record
  `screenshot` and `screenHash` (plus `snapshot` when available).
- **Steps**: each foreground act becomes a step; numeric `focus`/`click`
  targets keep the numeric index plus a `resolved` element identity
  (`{ id, role?, label? }`). After the act, the recorder observes every live
  surface host with `settled: false`, writing frames but no PNG yet. A successful `waitFor`, `getElement`, `getNode`, or
  `screenshot` refreshes the latest eligible step's observations with
  `settled: true` (including a fresh `videoAtMs`), records the wait
  descriptions in `meta.waits`, and for terminal non-video hosts renders that
  step's final PNG (the `screenshot` field) when the next step starts or at
  finalize. Video-backed hosts omit per-step `shots/*.png`; their video is
  bundled under `videos/<hostId>.mp4` and listed in the replay `videos` array
  (`{ host?, path, mime?, tStartNs?, durationMs?, meta? }`). Before the first
  act, a successful wait refreshes the boot observation and records
  `boot.meta.waits`. Frames written for every observation are
  content-addressed, so identical frames are stored once.
- **LLM answers** are background steps: reserved as
  `{ host: "llm", op: "respond", args: { call: "llm#1" } }` when the answer
  starts, then completed with the actual `outputs`, `meta.status`
  (`completed`, `interrupted`, or `abandoned`), and `meta.requestId`.
- **Tool handles** reserve and complete background
  `progress`/`succeed`/`fail` steps; raw tool acts are foreground steps.
- **Client lifecycle**: auto hosts are observed in `boot`; manual hosts join
  observations from their `env` `start` step onward and leave after `env`
  `stop`. Stopped host recordings are still exported.
- **Outcome**: `pass` or `fail` with optional `failure` and `failedStep`. A
  caught `UiWaitTimeoutError` can still end in a passing run (the step keeps its
  `failures` entry). A failing program attributes the failing act step when
  the fatal error matches its recorded failure; errors outside any act do not
  set `failedStep`.
- **Screen hash**: terminal `screenHash` is `sha256:` over styled spans after
  trailing blank cells are trimmed and volatile text is masked: spinner glyphs
  and the 8-cell activity bar, composer example hints
  (`Ask anything… "..."` / `Run a command… "..."`, complete suggestions across
  styled spans), the devtools `○ UI`
  runtime status, startup overlay lines, durations (`12ms`, `3s`, `1m 2s`),
  clock times, ISO timestamps, and ids (`ses_`, `msg_`, `call_`, `prt_`,
  `per_`, `inv_`, `tool_`). Image hosts hash the PNG bytes.
- **Using replays**: with replay exported, each run writes one zip archive at
  `RunReport.replay`; read it with `readReplay`/`readReplaySync` from
  `opencode-drive/replay/node` (path or bytes) or pass bytes to the
  browser-safe `opencode-drive/replay`, returning the decoded `replay` plus
  lazy `shots/`, `frames/`, and `videos/` access (frames validated as
  `TerminalFrame`, videos only from `videos/`).
  `opencode-drive/replay` exports the replay schemas/types,
  `decodeReplay`/`encodeReplay`, `encodeReplayArchive`, `screenHash`, and
  `maskScreenText`; `opencode-drive/replay/node` adds path reading,
  `ReplayStore`, and `ReplayRecorder`. The replay tree viewer is a separate
  consumer: each run is one path through the tree. It reads replay archives
  (or receives replay documents directly) and builds the tree in memory with a
  pure `buildTree`:
  roots group by host signature (sorted host ids, kinds, and rendering meta such
  as viewport/surface/renderer), and node keys combine `parentId`, a semantic
  action key, and the state key of all keyed hosts' `screenHash`/`stateHash`.
  The same action reaching different screens creates sibling nodes, badged as
  divergent with the differing hosts named; all-unsettled steps use a fixed
  `"unsettled"` state key so mid-flight frames do not split the tree. LLM
  streaming pacing (`delay`, `chunkSize`, `pause`) is dropped from semantic
  action keys. Every replay retains its node's panel per host for side-by-side
  comparison.

## UI control, mouse, and semantic nodes

UI actions are the canonical simulation protocol ops plus the Drive-local
`submit` convenience. Terminal `mouse` coordinates are zero-based absolute
cells; image host coordinates are logical points:

```ts
yield* hosts.alice.mouse({ action: "move", x: 20, y: 8 })
yield* hosts.alice.mouse({ action: "down", x: 20, y: 8, button: "left" })
yield* hosts.alice.mouse({ action: "move", x: 30, y: 8 })
yield* hosts.alice.mouse({ action: "up", x: 30, y: 8, button: "left" })
yield* hosts.alice.mouse({ action: "scroll", x: 30, y: 8, direction: "down" })
```

Buttons are `left` (default), `middle`, or `right`. Mouse modifiers are
`{ shift, alt, ctrl }`; keyboard modifiers are `{ ctrl, shift, meta, super,
hyper }`. `mouse` requires the optional `ui.mouse` endpoint capability and
fails `UiCapabilityError` before sending input on older endpoints.

Predicates passed to `waitFor` may return a boolean or an Effect. Semantic
queries use the versioned tree (stable ids, occurrence identity, role, label,
hierarchy, component state):

```ts
const allow = yield* hosts.alice.getNode({
  role: "option",
  label: "Allow once",
  selected: true,
})
yield* hosts.alice.click(allow)
```

`snapshot`, semantic nodes, and identity-checked semantic clicks are
negotiated optional capabilities; unsupported endpoints fail locally with
`UiCapabilityError`. `getElement`/`getNode` fail with ambiguous match errors
when more than one element matches. Error classes are exported by name and
under `Errors`, and `opencode-drive/driver` re-exports all of them; the tool
errors are also available as `Tool.Failure`, `Tool.ControlError`, and
`Tool.LifecycleError`.

## OpenCode targets, SDK, and external processes

- `opencode: { dev: "/path/to/opencode" }` runs the V2 development checkout's
  `packages/cli/src/index.ts` with its installed `@opentui/solid` preload and
  simulation support.
- `opencode: { command: ["opencode2", ...args] }` selects an explicit executable.
- Without either, Drive runs `opencode2` from `PATH`.
- `opencode: { env: { ... } }` adds child environment variables.
- `opencode: { compatibility: "required" | "preferred" }` controls protocol
  negotiation; the default `"preferred"` negotiates when supported and reports
  legacy fallback in `RunReport.compatibility`.

`ctx.opencode` is the generated SDK client connected to the isolated service:

```ts
const info = yield* ctx.opencode.server.info()
```

`ctx.environment` points another process (for example `opencode2 run`) at the
isolated service and configuration. Spread it over `process.env` and run in
`ctx.directory`:

```ts
import { Effect } from "effect"
import { Llm, OpenCodeDriver, llm, tui } from "opencode-drive"

export default OpenCodeDriver.use(
  { hosts: { alice: tui(), llm: llm() } },
  ({ directory, environment, hosts }) =>
    Effect.gen(function* () {
      yield* hosts.llm.queue(Llm.text("Fixed the flaky test."))
      const run = Bun.spawn(["opencode2", "run", "Fix the flaky test"], {
        cwd: directory,
        env: { ...process.env, ...environment },
      })
      yield* Effect.promise(() => run.exited)
    }),
)
```

The environment contains the isolation variables (simulation, registry,
config, DB, home/XDG paths, logging) rather than per-process variables such as
`OPENCODE_DRIVE` and `OPENCODE_DRIVE_MEDIA_DIR`. External processes share the
service, sessions, and simulated LLM, but Drive does not drive or record their
terminals.

## Cancellation

Cancellation uses Effect interruption. Interrupting the script or an
operation's fiber interrupts in-flight work and runs scoped finalizers; do not
introduce `AbortSignal` or Promise cancellation wrappers. The script API is
Effect-only: there is no Promise API or compatibility shim.

## Release validation

Before publishing a release, run the non-publishing validation command to
check, test, and inspect the packed artifact:

```sh
bun run release:validate
```
