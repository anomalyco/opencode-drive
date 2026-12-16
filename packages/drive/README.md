# opencode-drive

This project gives your agents control over OpenCode:

- Run it during development and let your agents see and poke at the running instance
- Allow your agents to run it in headless mode and drive it to test things

## Requirements

OpenCode Drive requires [Bun](https://bun.sh/) 1.3.14 or newer. MP4 recording export also requires `ffmpeg` on `PATH`.
Repository development, CI, and releases use Bun 1.4.2.

Effect programs must use `effect@4.0.1`, Drive's exact peer dependency.
The platform and test packages use the same release as the V2 client.
The exact `@opencode/client` version is pinned in
[`package.json`](package.json), which also selects its matching protocol and
schema packages. Install the exact `effect@4.0.1` peer so its types match the bundled V2 client.

Drive does not download or pin an OpenCode executable: it runs `opencode2` from
`PATH` unless the script's `opencode` option (`dev` or `command`) selects another target. New mouse
controls require a target advertising `ui.mouse` and `ui.recording.pointer`;
upgrading Drive's SDK dependency alone does not upgrade that executable.

Install dependencies with:

```sh
bun install
```

## Skill

```sh
npx skills add anomalyco/opencode-drive --agent opencode --skill opencode-drive
```

## Effect programs

The primary way to automate OpenCode is a default-exported, fully provided
Effect. Drive type-checks the module contract, compiles the script and its local
imports against the launching Drive toolchain, then validates and runs the
export in an isolated Bun process:

```ts
// drive.ts
import { OpenCodeDriver } from "opencode-drive"

export default OpenCodeDriver.use(({ ui }) =>
  ui.screenshot("home"),
)
```

```sh
opencode-drive run ./drive.ts
```

`run` accepts exactly one module path. It rejects `--command.*` flags, other
command flags, and application arguments after `--`. Backend and UI behavior
belongs in the Effect program.

`OpenCodeDriver.use` is the safe default. It owns the scope, observes backend
failure, settles queued LLM work, closes every TUI, and exports recordings
whether the program succeeds or fails:

```ts
import { Effect } from "effect"
import { Llm, OpenCodeDriver } from "opencode-drive"

export default OpenCodeDriver.use(
  {
    project: {
      git: true,
      files: { "src/value.ts": "export const value = 1\n" },
    },
  },
  ({ ui, llm }) =>
    Effect.gen(function* () {
      yield* llm.queue(Llm.text("The value is 1."))
      yield* ui.submit("Read src/value.ts")
      yield* ui.waitFor("The value is 1.")
    }),
)
```

Use `OpenCodeDriver.useReport` when the program also needs structured evidence.
It returns the program value plus a schema-validated report containing branded
artifact and recording paths, retention, and the negotiated or legacy
compatibility of every simulation endpoint:

```ts
const result = yield* OpenCodeDriver.useReport(options, program)
yield* Effect.log(result.report)
```

Drive prefers `simulation.handshake` and explicitly records legacy fallback.
Require negotiation when protocol skew must fail before the program runs:

```ts
OpenCodeDriver.use({
  opencode: { compatibility: "required" },
}, program)
```

Additional TUIs share the same server and LLM controller:

```ts
import { Effect } from "effect"
import { OpenCodeDriver } from "opencode-drive"

export default OpenCodeDriver.use((oc) =>
  Effect.gen(function* () {
    const secondary = yield* oc.tuis.launch({
      viewport: { cols: 120, rows: 40 },
    })
    yield* oc.ui.screenshot("primary")
    yield* secondary.ui.screenshot("secondary")
  }),
)
```

The generated OpenCode SDK client is exposed as `opencode`; launched frontend
processes are `tui` and `tuis`. This keeps SDK calls distinct from terminal UI
control:

```ts
const info = yield* opencode.server.info()
const frame = yield* tui.ui.capture()
```

Other processes can join the same isolated OpenCode. `environment` holds the
variables that point `opencode run`, an SDK script using service discovery, or
any other client at the driver's private service and configuration. Spread it
over `process.env` and run the process in `directory`, the isolated project:

```ts
import { Effect } from "effect"
import { Llm, OpenCodeDriver } from "opencode-drive"

export default OpenCodeDriver.use(({ llm, directory, environment }) =>
  Effect.gen(function* () {
    yield* llm.queue(Llm.text("Fixed the flaky test."))
    const run = Bun.spawn(["opencode2", "run", "Fix the flaky test"], {
      cwd: directory,
      env: { ...process.env, ...environment },
    })
    yield* Effect.promise(() => run.exited)
  }),
)
```

`environment` contains no Drive control variables, so these processes are
ordinary OpenCode clients. They share the service, sessions, and simulated LLM
with the TUIs, but Drive does not control or record their terminals.

Enable recording per TUI. Settlement finishes each timeline and exports its
video automatically:

```ts
import { Effect } from "effect"
import { OpenCodeDriver } from "opencode-drive"

export default OpenCodeDriver.use(
  { tui: { recording: true } },
  (oc) =>
    Effect.gen(function* () {
      yield* oc.ui.screenshot("recorded-home")
      yield* Effect.log(
        `recording will be exported to ${oc.tui.recording?.path}`,
      )
    }),
)
```

Set `keypressOverlay: true` alongside `recording: true` to show the latest
`press`, `enter`, and `arrow` operations as KeyCastr-style pills in screenshots
and the exported video:

```ts
OpenCodeDriver.use(
  { tui: { recording: true, keypressOverlay: true } },
  ({ ui }) => ui.press("p", { ctrl: true }),
)
```

For a named live recording, use
`opencode-drive start --name demo --record --keypress-overlay`. The overlay
represents Drive's semantic input operations; batched `ui.type` text is not
misrepresented as physical keystrokes.

Settlement errors are program failures. For example, output after a terminal
LLM event fails the run while `use` still closes TUIs and attempts recording
export:

```ts
import { Effect } from "effect"
import { Llm, OpenCodeDriver } from "opencode-drive"

export default OpenCodeDriver.use(({ ui, llm }) =>
  Effect.gen(function* () {
    yield* llm.queue(Llm.finish(), Llm.text("too late"))
    yield* ui.submit("trigger a response")
  }),
)
```

Use `OpenCodeDriver.make` only when the program needs explicit terminal
settlement. It requires a scope, and `driver.settle()` must run before leaving
that scope:

```ts
import { Effect } from "effect"
import { OpenCodeDriver } from "opencode-drive"

export default Effect.scoped(
  Effect.gen(function* () {
    const driver = yield* OpenCodeDriver.make()
    yield* driver.ui.screenshot("home")
    yield* driver.settle()
  }),
)
```

Use `opencode-drive check ./drive.ts` and `start --script` for the Effect-native
`defineScript` workflow described below.

## OpenCode development

Run this:

```sh
OPENCODE_DRIVE=1 bun run dev
```

If you installed the skill file, OpenCode will be able to see and interact with the running instance.

## Using with agents

Install the skill file above and ask the agent to test various flows with the app. Start with `--record` when you want a video; `opencode-drive stop` then exports the complete session and prints its path.

Screenshots and videos are written beneath `<system temp>/opencode-drive/output/<run-id>/<generation-id>`, so named outputs cannot overwrite media from earlier runs or restarts. Set `OPENCODE_DRIVE_MEDIA_DIR` to use a different media root.

Captured frames use the official full Commit Mono v1.143 faces at 16px with bundled Noto Symbols, Symbols 2, and Math fallbacks in a fixed 10x20 cell grid. Set `OPENCODE_DRIVE_FONT` to a comma-separated list of font files (for example regular, bold, italic, and bold-italic faces) to use a different primary capture font without changing the symbol fallback or cell geometry.

## UI development

### Mouse control and recorded pointer

`ui.mouse` dispatches real mouse input through OpenCode's renderer. Coordinates
are zero-based terminal cells, absolute within the current viewport. Moves run
native hover/leave handlers; a move while a button is down drags. Existing
`ui.click(element, { x, y })` remains target-relative.

```ts
yield* ui.mouse({ action: "move", x: 20, y: 8 })
yield* ui.mouse({ action: "down", x: 20, y: 8, button: "left" })
yield* ui.mouse({ action: "move", x: 30, y: 8 })
yield* ui.mouse({ action: "up", x: 30, y: 8, button: "left" })
yield* ui.mouse({ action: "scroll", x: 30, y: 8, direction: "down" })
```

Buttons are `left` (default), `middle`, or `right`. Mouse modifiers use
`{ shift, alt, ctrl }`; keyboard modifiers retain their existing `meta` spelling.
The CLI takes the same protocol parameters with `--command.ui.mouse`.
`ui.mouse` requires the optional `ui.mouse` endpoint capability. Unsupported
endpoints fail with `UiCapabilityError` before input is sent; older endpoints
remain usable for existing operations.

Enable a minimal spring-animated cursor in exported videos:

```ts
OpenCodeDriver.use({
  tui: {
    recording: true,
    pointerOverlay: { leadMs: 180, lingerMs: 700, motionMs: 500, curve: 0.06 },
  },
}, ({ ui }) => ui.mouse({ action: "move", x: 20, y: 8 }))
```

`pointerOverlay: true` uses those defaults. Live CLI runs use
`start --record --pointer-overlay`. This requires an OpenCode build advertising
`ui.recording.pointer`; Drive does not silently manufacture mouse evidence for
older endpoints. The overlay is off by default and affects videos, not the
terminal text caret or raw screenshots.

OpenCode records actual input positions in `*.pointers.jsonl` beside the terminal
timeline using the same monotonic clock. Keep this sidecar when copying a
recording. `exportRecording(timeline, output, { pointerOverlay: true })` can
re-render it, including trimmed, sped-up, or held clips. Holds freeze the whole
composition. Keypress labels still use their own output-time display duration.
Visibility windows are bounded by retained recording time: export does not add
extra pre/post-roll. Clips crop the raw composition, so an approach to an input
just outside the clip may still be visible.

The pointer appears before input, follows a small arc to the recorded cell with
a critically damped Motion spring, and lingers after it. It arrives exactly at
the input time without overshooting; nearby interactions stay connected.
`curve` controls the arc height as a fraction of the pixel distance (capped at
24px); set it to `0` for straight travel. Held drags always follow straight
segments between recorded points. Motion's sampler runs without React or a browser.
This is presentation-only: enabling it
does not delay a script or send extra moves. To test hover along a path, send
real intermediate `ui.mouse` moves. The runnable
[`test/manual/pointer-demo.ts`](test/manual/pointer-demo.ts) checks production
hover/leave and click behavior and exports a wide/narrow recording.

If you are doing UI development in OpenCode, you might want to run it in a simulated mode. This allows `opencode-drive` to drive it and always put it into a state that you want to see.

Run it in visible mode:

```sh
opencode-drive start --visible --dev ~/projects/opencode
```

Initialize first when you need to customize the isolated environment before OpenCode starts:

```sh
artifacts=$(opencode-drive init --name demo)
cp -R ./fixtures/home/. "$artifacts/"
cp -R ./fixtures/project/. "$artifacts/files/"
opencode-drive start --name demo --visible --dev ~/projects/opencode
```

`start` reuses the prepared artifacts for that name. If `init` was not run, `start` initializes them automatically.

Drive uses an in-memory OpenCode database by default. Set
`OPENCODE_DRIVE_DB` when a test restarts the OpenCode service and needs sessions
to survive the replacement process. Relative paths resolve inside the isolated
run's OpenCode data directory:

```sh
OPENCODE_DRIVE_DB=restart.sqlite \
  opencode-drive start --name restart-demo --script ./restart.ts
```

Remove artifact directories left by sessions that are no longer active:

```sh
opencode-drive prune
```

Prune one inactive instance's artifacts by instance name, or force removal of all artifact directories:

```sh
opencode-drive prune --name demo
opencode-drive prune --force
```

While developing, you can run `opencode-drive restart` to restart only the UI (the server will persist as a separate process). Do this with agents, and they will always restart and get the UI where you want it to be automatically.

View the [skills file](https://github.com/anomalyco/opencode-drive/blob/main/skills/opencode-drive/SKILL.md) for more details about the CLI.

## Effect script API

Scripted runs use one fully typed, Effect-only definition. `setup` and `run`
return Effects; Promise callbacks are not part of the API:

```sh
opencode-drive script init ./drive.ts
```

This creates a canonical starter without overwriting an existing file. The
generated script is ready for `opencode-drive check ./drive.ts` and
`start --script ./drive.ts`.

```ts
import { Effect } from "effect"
import { defineScript, Llm } from "opencode-drive"

export default defineScript({
  config: {
    autoupdate: false,
  },
  tuiConfig: {
    theme: { name: "opencode", mode: "dark" },
  },
  project: {
    git: true,
    files: {
      "src/example.ts": "export const value = 1\n",
    },
  },
  setup: ({ config, tuiConfig }) =>
    Effect.sync(() => {
      config.username = "Drive"
      tuiConfig.scroll = { speed: 1 }
    }),
  run: ({ ui, llm }) =>
    Effect.gen(function* () {
      yield* ui.submit("Read src/example.ts")
      yield* llm.send(Llm.text("The value is 1."))
      yield* ui.waitFor("The value is 1.")
    }),
})
```

`project.name` names the isolated project directory, which OpenCode shows as
`~/<name>` in the prompt footer and next to every session; it defaults to
`files`. Read the resulting path from `directory` on the driver or script
context instead of joining it onto `artifacts`.

`project.files` seeds the isolated project before `setup` runs. With
`project.git: true`, Drive creates a fresh repository and commits the complete
pre-launch state, including files written in `setup`. A prepared repository is
never replaced; omit `project.git` when an `init` step supplies Git history.
Declared `config` and `tuiConfig` values are deeply merged over fixture
`.opencode/opencode.jsonc` and `.opencode/cli.json` files. Arrays replace
instead of merging, and mutations made in `setup` take final precedence.

`tuiConfig` retains its public option name and contains current V2 CLI settings.
Drive's isolated `OPENCODE_CONFIG_DIR` points to the fixture's `.opencode`
directory, so `cli.json` is consumed as global terminal configuration without
changing the installed client's files. Legacy `tui.jsonc` is not emitted.

The simulated model is an ordinary provider in the fixture configuration, so
screenshots and recordings can show a realistic name. Requests reach Drive's
LLM controller for any model of the `simulation` provider, so `config` can
rename the provider, add a model under any ID, and select it:

```ts
OpenCodeDriver.use({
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
}, program)
```

The prompt footer then reads `Claude Opus 5.5 Anthropic`. Deep merging keeps
the default `gpt-sim-model` available.

Scripted TUIs connect explicitly to Drive's owned server endpoint. The endpoint
and existing registered credential remain usable across manual server restarts;
the TUI does not elect a competing managed service during an outage. Network
chaos routes this same explicit connection through the proxy. Non-scripted live
launches keep their existing managed-service behavior.

Attach arbitrary provider-backed tools at runtime with their JSON schemas, then
take and settle native OpenCode invocations by model call ID. `attach` replaces
the complete dynamic set atomically; it does not affect the built-in adapters
configured through the driver or script `tools` option.

```ts
import { Effect } from "effect"
import { Llm, OpenCodeDriver } from "opencode-drive"

export default OpenCodeDriver.use(({ tools, llm, ui }) =>
  Effect.gen(function* () {
    yield* tools.attach({
      tools: [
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
        },
      ],
    })
    yield* llm.queue(
      Llm.toolCall({
        index: 0,
        id: "call_lookup",
        name: "lookup",
        input: { query: "meaning" },
      }),
      Llm.finish("tool-calls"),
    )
    yield* ui.submit("Look up the meaning")

    const lookup = yield* tools.take("call_lookup")
    yield* lookup.progress({
      phase: "searching",
      output: "Searching",
    })
    yield* lookup.finish({
      structured: { answer: 42 },
      content: [{ type: "text", text: "42" }],
    })
  }),
)
```

Drive owns progress sequence numbers and retries uncertain operations without
rerunning a claimed call. `awaitCancelled()` completes when OpenCode interrupts
the native invocation before `finish` or `fail`. Dynamic registrations survive
the tool-only controller reconnecting; an intentional server generation change
cancels unresolved calls and reapplies the desired set after launch.

Dynamic tool progress follows the current V2 protocol: pass a JSON metadata
record directly, not a `{ structured, content }` wrapper. The model call ID is
`lookup.context.id`; `lookup.id` remains the producer invocation ID. Terminal
`finish({ structured, content })` is unchanged.

Declare which built-in tools Drive should intercept with `tools`, then control
their invocations inside `run`. Each tool controller accepts calls in arrival
order or by the stable call ID chosen in `Llm.toolCall`:

```ts
import { Effect } from "effect"
import { defineScript, Llm } from "opencode-drive"

export default defineScript({
  tools: ["shell"],
  run: ({ ui, llm, tools }) =>
    Effect.gen(function* () {
      const shells = yield* tools.control("shell")
      yield* llm.queue(
        Llm.toolCall({
          index: 0,
          id: "call_shell",
          name: "shell",
          input: { command: "deploy production" },
        }),
        Llm.finish("tool-calls"),
      )
      yield* ui.submit("Deploy production")
      const shell = yield* shells.take("call_shell")
      yield* shell.progress(`Running: ${shell.input.command}...\n`)
      yield* shell.succeed({ output: "Controlled output\n", exit: 0 })
    }),
})
```

Use `calls.take(id)` to coordinate known parallel calls independently, or
`calls.take()` to accept the next unclaimed invocation. A controlled call can
emit progress and then succeed or fail exactly once. `awaitInterrupted()`
observes OpenCode interruption or transport disconnection. Drive interrupts
all unresolved calls when it shuts down.

The original `tools(registry)` callback remains available for fixed handlers
that do not need orchestration from `run`. Foreground handler Effects are
interrupted when OpenCode interrupts the session, the transport disconnects,
or Drive shuts down. Detached background shell handlers continue after their
launch response and are interrupted when Drive shuts down.

Only declared or registered tools are replaced. Unhandled tools continue to
use OpenCode's real implementations. Each `progress` value replaces the
visible tool output; send accumulated output when earlier lines should remain
visible.
Supported adapters are `shell`, `webfetch`, `websearch`, and `write`; each handler
receives its canonical typed V2 input and maintains an independent call index.
When a shell call sets `background: true`, Drive returns immediately with the
OpenCode tool call ID as `shellID`, keeps the handler running, and injects the
terminal `completed`, `error`, or `cancelled` result into the session
automatically. Background handlers are cancelled when Drive shuts down.

Type-check every new or edited script before running it:

```sh
opencode-drive check ./drive.ts
```

Drive resolves its script API, Effect, Bun declarations, and `tsgo` from the
launching installation without installing packages or modifying the script's
directory. When it detects an old Promise-style `setup`, `run`, or `ui.waitFor`
callback, it prints the equivalent Effect shape after the TypeScript
diagnostics. Use `Effect.sleep(milliseconds)` for unconditional delays.

The `fs`, `ui`, `llm`, `tools`, `server`, and `tuis` capabilities expose
Effect-returning operations. Compose them with `yield*`, `Effect.flatMap`, or
other Effect operators. Scripts receive the same `TerminalUi`, `Tui`, `Tuis`, and TUI
options as `OpenCodeDriver`; `defineScript` does not define a second
programmatic interface. Predicates passed to `ui.waitFor` may return a boolean
or an Effect.

Set `launch: "gui"` to drive OpenCode Desktop instead of a TUI. Drive starts
the shared server, launches Desktop against it, and passes the Desktop window
as `gui`, a Playwright `Page`; `tui` and `ui` are undefined. With `opencode: { dev }`, Drive runs
`bun run dev:desktop` from that checkout. Otherwise it launches a packaged app,
`/Applications/OpenCode.app` by default on macOS, and serves with that app's
bundled CLI:

```ts
import { Effect } from "effect"
import { defineScript, Llm } from "opencode-drive"

export default defineScript({
  launch: "gui",
  gui: { app: "/Applications/OpenCode.app" },
  run: ({ gui, llm }) =>
    Effect.gen(function* () {
      yield* llm.queue(Llm.text("Hello from Desktop"))
      yield* Effect.promise(async () => {
        const editor = gui.locator('[data-component="composer-editor"]')
        await editor.fill("Say hello")
        await editor.press("Enter")
        await gui.getByText("Hello from Desktop").waitFor()
      })
    }),
})
```

Desktop runs with an isolated profile and never touches your installed app's
data.

Set `launch: "gui-rune"` to drive the Rune desktop app
([`anomalyco/rune-desktop`](https://github.com/anomalyco/rune-desktop)) headless.
Drive starts the shared server, launches Rune with no window against it, and
connects to Rune's simulation UI endpoint. Rune declares the protocol's image
surface, so `run` gets an `ImageUi`: the core every surface shares (`type`,
`press`, `submit`, `click` by element or semantic node, `mouse`, `resize`,
`state`, `snapshot` of Rune's element tree with ids, roles, labels and bounds,
`matches`, `waitFor`, `getNode`, `screenshot`) plus `ui.captureImage()`, Rune's
own pixels rendered offscreen as a PNG (`ui.captureImage` on the wire).
`ui.screenshot` saves that PNG. Coordinates and sizes are logical points rather
than terminal cells. `tui` and `gui` are undefined.

The surfaces are typed apart: a TUI script's `ui` is a `TerminalUi` with
`ui.capture()` (the cell frame) and no `captureImage`, and a Rune script's `ui`
has `captureImage` and no `capture`. `ui.screenshot(name)` is the one way to
get an image from either.

Upgrading: these are breaking type moves. The terminal frame's schemas moved from
`Frontend` to the `Terminal` module (`Frontend.CapturedFrame`,
`Frontend.CapturedImage`, `Frontend.Color` and `Frontend.RecordingFinish` are
now `Terminal.CapturedFrame`, `Terminal.CapturedImage`, `Terminal.Color` and
`Terminal.RecordingFinish`), and the UI type that has `capture()` is now
`TerminalUi`; `Ui` is the core every surface shares, without `capture`.

On an image surface every coordinate and size is in logical points:
`ui.mouse`, `ui.click` positions, element bounds, and `ui.resize({ cols, rows })`,
whose `cols` and `rows` are the width and height in points. Rune maps
`ctrl` to the shortcut modifier off macOS; on macOS the Cmd key is `super`
(`ui.press("k", { super: true })` is Cmd+K).

```ts
import { Effect } from "effect"
import { defineScript, Llm } from "opencode-drive"

export default defineScript({
  launch: "gui-rune",
  rune: { viewport: { width: 1280, height: 800 }, scale: 2, theme: "dark" },
  run: ({ ui, llm }) =>
    Effect.gen(function* () {
      yield* llm.queue(Llm.text("Hello from Rune"))
      yield* ui.submit("Say hello")
      yield* ui.waitFor("Hello from Rune")
      yield* ui.screenshot("hello")
    }),
})
```

Pick the app with `rune.binary` (an `opencode-desktop` executable) or
`rune.checkout` (a rune-desktop checkout that Drive builds with
`cargo build -p opencode-desktop`; `rune.dev` is an alias):

```sh
# In the script: rune: { binary: "..." } or rune: { checkout: "..." }
opencode-drive run ./rune.ts
```

Rune connects with the server's credential, runs in folders of its own under the
run's artifacts (`RUNE_DIRS_ROOT`), skips onboarding and opens a new session in
the script's project with its composer focused before `run` starts. On Linux
it renders with Mesa's lavapipe (`VK_ICD_FILENAMES`) unless that variable is
already set, so it needs no GPU or display. Captures land moving animations
first, so screenshots are repeatable apart from looping indicators and
run-specific text such as the artifacts path. Before `run` starts Drive also
waits for the composer's model picker to show the configured model's provider
and name, so the first screenshot doesn't depend on how fast the catalog
arrived. Rune serves the instance's UI endpoint, so
`opencode-drive send --name <name> --command.ui.captureImage` (or any other
`--command.ui.*`) reaches it; TUIs a gui-rune script launches get endpoints of
their own. Rune always runs headless: `--visible` is rejected. Recording (`--record`,
`ui.recording.finish`) belongs to the terminal surface and is not available for
Rune yet. Wait timeouts on Rune carry no `error.frame`.

Set `launch: "manual"` to launch the shared OpenCode server and every TUI
explicitly:

```ts
import { Effect } from "effect"
import { defineScript } from "opencode-drive"

export default defineScript({
  launch: "manual",
  run: ({ ui, server, tuis }) =>
    Effect.gen(function* () {
      // ui is null in manual mode.
      yield* server.launch()
      const alice = yield* tuis.launch("alice")
      const bob = yield* tuis.launch("bob")
      yield* alice.ui.submit("Hello from Alice")
      yield* bob.ui.screenshot("bob-view")
    }),
})
```

Only one server may be launched per script. All TUIs share its LLM backend. TUI
processes and compiled script artifacts are cleaned up when the script ends.

`yield* server.kill()` stops the server so it can be launched again later.
`yield* tui.close()` closes a TUI, after which its name may be reused.

Pass `{ recording: true }` to record an individual TUI:

```ts
const alice = yield* tuis.launch("alice", { recording: true })
yield* alice.ui.submit("Hello")
yield* alice.close()
```

Recordings are exported when the script settles. Call
`alice.recording.finish()` only when the video is needed before settlement.

Background title requests receive `OpenCode Drive` by default and do not
consume `llm.queue`, `llm.send`, or `llm.serve` responses. Manual-launch
scripts can customize them before starting the server:

```ts
yield* llm.title(() => Effect.succeed("Custom title"))
yield* server.launch()
```

Use `yield* llm.send(...)` to wait for and complete the next request or `yield*
llm.queue(...)` to declare future responses upfront. For ongoing responses,
the handler passed to `llm.serve` returns an Effect `Stream`:

```ts
import { Stream } from "effect"
import { Llm } from "opencode-drive"

yield* llm.serve((_request, index) =>
  Stream.make(Llm.text(`Response ${index + 1}`)),
)
```

The backend connection, default `finish("stop")`, and cleanup are automatic.
Cancellation is represented by Effect interruption: interrupting the script or
the fiber running an operation interrupts its in-flight work and runs scoped
finalizers. There is no Promise compatibility shim or separate cancellation
API. All public script types are canonically defined in
[`src/script/types.ts`](./src/script/types.ts), which can be provided directly
to an authoring agent.

`Llm.text()` streams text in randomized chunks. It defaults to a 2 ms delay and
a target chunk size of 15 characters, varied by plus or minus 5 per chunk:

```ts
Llm.text("A deliberately slower response", { delay: 20, chunkSize: 10 })
```

`Llm.reasoning()` accepts the same streaming options. Use
`Llm.pause(milliseconds)` to add timing between any two outputs.

`Llm.toolCall()` emits a complete call atomically by default. Pass the same
streaming options to expose partial JSON input while it is generated:

```ts
Llm.toolCall(
  {
    index: 0,
    id: "call_patch",
    name: "patch",
    input: { patchText: "*** Begin Patch\n*** End Patch" },
  },
  { delay: 40, chunkSize: 12 },
)
```

Finish a tool-calling response with `Llm.finish("tool-calls")`. Streamed calls
drive OpenCode's normal tool-input start, delta, and end lifecycle; `Llm.raw()`
remains available for provider-wire scenarios not covered by these helpers.

Current OpenCode simulation endpoints expose a semantic UI tree alongside
renderer state and terminal capture. Use `ui.snapshot()` for the complete
versioned tree or `ui.getNode()` to poll for one exact semantic match. Semantic
nodes carry stable IDs, optional occurrence identity, role, label, hierarchy,
component-owned state, and a transient element handle that `ui.click()` can
resolve safely:

```ts
const allow = yield* ui.getNode({
  role: "option",
  label: "Allow once",
  selected: true,
  disabled: false,
})

yield* ui.click(allow)
```

`ui.snapshot` and atomic semantic clicks are negotiated as optional
capabilities so ordinary operations remain compatible with older OpenCode
checkouts. Calling `ui.snapshot()`, `ui.getNode()`, or `ui.click(node)` when its
required capability is unavailable fails locally with `UiCapabilityError`.

Capability errors are typed and the concrete classes are grouped under
`Errors`. The two timeout classes differ in severity: `UiTimeoutError` means a
UI RPC went unanswered — the control plane is unresponsive — and remains
owner-fatal even when caught. `UiWaitTimeoutError` means a wait deadline
(`ui.waitFor`, `ui.getElement`, `ui.getNode`) passed while the control plane
stayed responsive; scripts may catch it to branch on "did X appear in time?".
Recover locally only from errors for which the script has a truthful fallback:

Wait timeouts on a terminal make one best-effort, bounded `ui.capture` request. When it
succeeds, the resulting normalized terminal frame is available as
`error.frame` without creating or retaining a screenshot file. RPC-level
timeouts and failed diagnostic captures leave `error.frame` undefined.

```ts
import { Effect } from "effect"
import { Errors } from "opencode-drive"

yield* ui.getElement({ editor: true }).pipe(
  Effect.catchTag("UiElementAmbiguousError", (error) =>
    Effect.logWarning(`Matched ${error.count} editors`),
  ),
)

const isFileSystemError = (error: unknown) =>
  error instanceof Errors.FileSystemError
```

## Release validation

Before publishing a release, run the non-publishing validation command to
check, test, and inspect the packed artifact:

```sh
bun run release:validate
```
