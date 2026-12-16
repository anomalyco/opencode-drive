# OpenCode Drive

This monorepo contains the public `opencode-drive` package and its private OpenCode UI catalog.

- [`packages/drive`](packages/drive): drive isolated OpenCode TUIs and the Rune desktop with scripted hosts, simulated LLMs and tools, recordings, and replay-v1 runs.
- [`apps/catalog`](apps/catalog): capture and browse deterministic OpenCode UI flows.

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
opencode-drive check ./drive.ts
opencode-drive script init ./drive.ts
```

By default every run records a `replay-v1` document under `<media>/replay/` and reports its absolute path on `RunReport.replay` (`OpenCodeDriver.useReport` returns `{ value, report }`; `OpenCodeDriver.make` exposes `settle()`). Pass `replay: false` to opt out. A replay contains the observed `hosts`, a `boot` observation, `steps`, and an `outcome`: each foreground `act` is a step with observations of every live surface host, while LLM answers and tool callbacks are background steps. Terminal observations carry `screenHash` values with volatile text (spinners, durations, clocks, timestamps, and ids) masked; content-addressed `frames/` and `shots/` files hold terminal frames and screenshots. Successful `waitFor`, `getElement`, `getNode`, and `screenshot` queries settle the current step (`settled: true`) and record `meta.waits`. Inspect `shots/` directly or decode `replay.json` with `decodeReplay` from `opencode-drive/replay`; a replay-tree viewer is a separate consumer that builds trees from `*/replay/replay.json` (this repository writes the format and does not ship a viewer command).

```bash
bun install
bun run check
bun run test
bun run catalog
```

See [`packages/drive/README.md`](packages/drive/README.md) for package usage, [`packages/drive/docs/open-code-driver-api.md`](packages/drive/docs/open-code-driver-api.md) for the full API, and [`skills/opencode-drive/SKILL.md`](skills/opencode-drive/SKILL.md) for agent guidance.
