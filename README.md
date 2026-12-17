# OpenCode Drive

This monorepo contains the public `opencode-drive` package.

- [`packages/drive`](packages/drive): drive isolated OpenCode TUIs and the Rune desktop with scripted hosts, simulated LLMs and tools, opt-in video exports, and replay-v1 runs.

OpenCode Drive v3 is script-only. A script is a default-exported `OpenCodeDriver.use` Effect that declares `hosts` up front and drives them with typed helpers, queries, and the raw `act({ host, op, args })` action. The OpenCode checkout or command comes from the script's `opencode: { dev | command }` option; the CLI takes no target flags:

```ts
import { Effect } from "effect"
import { Llm, OpenCodeDriver, llm, tui } from "opencode-drive"

export default OpenCodeDriver.use(
  {
    project: { git: true, files: { "src/value.ts": "export const value = 1\n" } },
    hosts: { alice: tui(), llm: llm() },
  },
  ({ hosts }) =>
    Effect.gen(function* () {
      yield* hosts.llm.queue(Llm.text("The value is 1."))
      yield* hosts.alice.submit("Read src/value.ts")
      yield* hosts.alice.waitFor("The value is 1.")
    }),
)
```

```bash
opencode-drive run ./drive.ts
opencode-drive run ./drive.ts --export replay,video
opencode-drive check ./drive.ts
opencode-drive script init ./drive.ts
```

Exports are CLI-only and off by default: `run` without `--export` writes no replay archive and no MP4s. `--export` takes `replay`, `video`, or `replay,video` (comma-separated; `none` means nothing). `--export replay` writes one `replay-v1` zip archive at `<media>/replay-<runId>.replay.zip` and reports its absolute path on `RunReport.replay`; `--export video` records every TUI host and reports one MP4 per host on `RunReport.recordings` (named `recording-<hostId>.mp4`, with `-2`, `-3`, … if a host records again). Programmatic `OpenCodeDriver.make`/`useReport` take `export` (default none); `OpenCodeDriver.useReport` returns `{ value, report }`, `OpenCodeDriver.make` exposes `settle()`, and `run` prints exactly one line per export on stdout and nothing else for exports: `replay: <absolute path to .replay.zip>` and `recording: <absolute path to .mp4>` per recorded host. A zip central directory lets a viewer read `replay.json` and individual screenshots without extracting everything; PNGs are stored uncompressed and JSON (`replay.json`, `frames/*.json`) is DEFLATE-compressed, with the same paths inside the archive (`replay.json`, `shots/…`, `frames/…`). A replay contains the observed `hosts`, a `boot` observation, `steps`, and an `outcome`: each foreground `act` is a step with observations of every live surface host, while LLM answers and tool callbacks are background steps. Terminal observations carry `screenHash` values with volatile text (spinners, durations, clocks, timestamps, and ids) masked; content-addressed `frames/` and `shots/` files hold terminal frames and screenshots. Successful `waitFor`, `getElement`, `getNode`, and `screenshot` queries settle the current step (`settled: true`) and record `meta.waits`. Read an archive's bytes in a browser or anywhere with `readReplay`/`readReplaySync` from `opencode-drive/replay` (browser-safe: schemas, decoders, hashing, and zip reading via fflate), or use `opencode-drive/replay/node` for path reading plus `ReplayStore`/`ReplayRecorder`; the result gives the decoded replay plus lazy `read`/`readText`/`readFrame`/`readShot` (frames only from `frames/`, validated as `TerminalFrame`). `decodeReplay` decodes a parsed `replay.json` object. A replay-tree viewer is a separate consumer that reads replay archives (this repository writes the format and does not ship a viewer command).

```bash
bun install
bun run check
bun run test
```

See [`packages/drive/README.md`](packages/drive/README.md) for package usage, [`packages/drive/docs/open-code-driver-api.md`](packages/drive/docs/open-code-driver-api.md) for the full API, and [`skills/opencode-drive/SKILL.md`](skills/opencode-drive/SKILL.md) for agent guidance.
