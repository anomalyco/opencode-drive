# OpenCode Drive

This monorepo contains the public `opencode-drive` package and its private OpenCode UI catalog.

- [`packages/drive`](packages/drive): drive isolated OpenCode TUIs and the Rune desktop with scripted hosts, simulated LLMs and tools, recordings, and replay-v1 runs.
- [`apps/catalog`](apps/catalog): capture and browse deterministic OpenCode UI flows.

OpenCode Drive v3 is script-only. A script is a default-exported `OpenCodeDriver.use` Effect that declares `hosts` up front and drives them with typed helpers, queries, and the raw `act({ host, op, args })` action:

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

Every run writes a `replay-v1` document (steps, per-host observations, screenshots, and masked screen hashes) by default and returns its path on `RunReport.replay`.

```bash
bun install
bun run check
bun run test
bun run catalog
```

See [`packages/drive/README.md`](packages/drive/README.md) for package usage, [`packages/drive/docs/open-code-driver-api.md`](packages/drive/docs/open-code-driver-api.md) for the full API, and [`skills/opencode-drive/SKILL.md`](skills/opencode-drive/SKILL.md) for agent guidance.
