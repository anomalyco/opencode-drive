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

Exports are CLI-only and off by default: `run` without `--export` writes no replay archive and no MP4s. `--export` takes `replay`, `video`, or `replay,video` (comma-separated; `none` means nothing). `--export replay` implies video: it records every surface host (`tui()` and `gui()`), bundles each MP4 inside one `replay-v1` zip archive at `<media>/replay-<runId>.replay.zip` under `videos/<hostId>.mp4` (zip STORE), deletes the temporary MP4 after bundling, and prints only `replay: <path>`. `--export video` records every `tui()` and `gui()` host (Rune records and encodes GUI video natively through its launch manifest and `ui.recording.finish`; older Rune builds without that capability fall back to `shots/*.png` replay observations) and reports one MP4 per host on `RunReport.recordings` (named `recording-<hostId>.mp4`, with `-2`, `-3`, … if a host records again). `--export replay,video` emits both the archive and the standalone MP4s. Programmatic `OpenCodeDriver.make`/`useReport` take `export` (default none); `OpenCodeDriver.useReport` returns `{ value, report }`, `OpenCodeDriver.make` exposes `settle()`, and `run` prints exactly one line per written export on stdout: `replay: <absolute path to .replay.zip>` and `recording: <absolute path to .mp4>` per standalone host video. A zip central directory lets a viewer read `replay.json` and individual screenshots without extracting everything; binary entries (PNGs and MP4s) are stored uncompressed and JSON (`replay.json`, `frames/*.json`) is DEFLATE-compressed, with paths inside the archive (`replay.json`, `frames/…`, `videos/…`, and `shots/…` only for non-video hosts). A replay contains the observed `hosts`, a `boot` observation, `steps`, an optional `videos` array, and an `outcome`: each foreground `act` is a step with observations of every live surface host, while LLM answers and tool callbacks are background steps. Terminal observations carry `screenHash` values with volatile text (spinners, durations, clocks, timestamps, and ids) masked; video-backed observations carry `videoAtMs` so viewers seek straight to the settled frame, and skip redundant per-step `shots/*.png` (keeping `frames/` + `screenHash` for terminals). Successful `waitFor`, `getElement`, `getNode`, and `screenshot` queries settle the current step (`settled: true`), refresh `videoAtMs`, and record `meta.waits`. Read an archive's bytes in a browser or anywhere with `readReplay`/`readReplaySync` from `opencode-drive/replay` (browser-safe: schemas, decoders, hashing, and zip reading via fflate), or use `opencode-drive/replay/node` for path reading plus `ReplayStore`/`ReplayRecorder`; the result gives the decoded replay plus lazy `read`/`readText`/`readFrame`/`readShot`/`readVideo` (frames only from `frames/`, validated as `TerminalFrame`; videos only from `videos/`, zero-copy for STORED MP4s). `decodeReplay` decodes a parsed `replay.json` object. A replay-tree viewer is a separate consumer that reads replay archives (this repository writes the format and does not ship a viewer command).

```bash
bun install
bun run check
bun run test
```

See [`packages/drive/README.md`](packages/drive/README.md) for package usage, [`packages/drive/docs/open-code-driver-api.md`](packages/drive/docs/open-code-driver-api.md) for the full API, and [`skills/opencode-drive/SKILL.md`](skills/opencode-drive/SKILL.md) for agent guidance.
