# OpenCode Terminal Catalog Agent Guide

## Purpose

This repository is the OpenCode-specific catalog application. It owns the scripted state suite, authored taxonomy, variant manifests, raw frame artifacts, browser renderer, review interactions, and deployment.

OpenCode Drive is the generic lifecycle and automation module. Do not move catalog concepts, OpenCode screen IDs, taxonomies, or comparison UI into Drive.

## Architecture

```text
OpenCode simulation protocol
  ui.capture -> normalized terminal frame
            |
OpenCode Drive
  isolated lifecycle + hosts/act + typed UI/LLM/tool control
            |
Terminal catalog capture runner
  authored scenario + variants + deterministic manifest
            |
Catalog compiler
  boundary validation + taxonomy/flow compilation
            |
React catalog
  canvas renderer + filtering + variant navigation
```

The module seams are:

- `scripts/capture-opencode-drive.ts`: executes the canonical state scenario against one or more variants.
- `catalog/schema.ts`: versioned persisted and browser data contracts.
- `catalog/authoring.ts`: validates the capture graph and compiles authored metadata.
- `src/components/TerminalFrame.tsx`: derives canvas pixels from normalized frames.
- `src/App.tsx`: owns active variant and selected screen state.

## State Addresses

Executable states have canonical `<flow-id>/<state-id>` addresses. The catalog viewer's **Copy ID** action copies that address in flow mode. In screen and UI-element modes it copies the standalone capture ID.

Resolve and reproduce an executable state with:

```bash
bun run reproduce -- patch-success-lifecycle/permission-prompt \
  --opencode /path/to/opencode
```

The command executes the recipe only through the selected state and prints the path to a normalized `opencode-terminal-frame-v1` artifact. `apps/catalog/scenarios/index.ts` is the executable-flow registry used for string resolution. An address is agent-replayable only after its flow is registered there; narrative catalog flows that have not migrated to executable recipes are browse-only.

## Protocol Convention

Host `act` operations and typed helpers mirror the canonical OpenCode simulation protocol in `packages/drive/src/client/protocol.ts`: the core (`src/simulation/protocol.ts`) and one module per surface (`src/simulation/protocol/terminal.ts`, `image.ts`), copied from OpenCode's `packages/protocol/src/simulation.ts` and `simulation/*.ts`. Keep op names and argument shapes identical to the frontend protocol, and copy protocol updates from OpenCode together with the matching host operations and helpers. A surface's methods appear only on that surface's host: `tui()` exposes the terminal surface, `gui()` exposes the image surface. Do not add aliases or convenience protocol methods.

`submit` on UI hosts and `screenshot` on UI queries are the two deliberate Drive-local conveniences. A terminal exposes `capture` (a renderer-neutral RGBA terminal frame); Drive implements `screenshot` by calling `capture`, rendering that frame to a PNG, and returning its absolute path. An image frontend exposes `captureImage` (a PNG); its `screenshot` writes that image as is. Do not add `screenshot` to the OpenCode wire protocol, require an OpenCode endpoint to declare a media directory, or expose media-directory bookkeeping in normal usage. Backend LLM and tool control belongs in scripts through hosts and `act`, never CLI flags.

`ui.capture` landed on OpenCode's `v2` branch in anomalyco/opencode#37135.

## Frame Contract

`opencode-terminal-frame-v1` is the authoritative visual artifact. It contains:

- `cols`, `rows`, and cursor coordinates.
- Lines of run-length-encoded spans.
- Span text and display-cell width.
- Resolved RGBA foreground/background tuples.
- OpenTUI text-attribute bits.

PNG is not authoritative. Do not reintroduce routine checked-in PNG capture.

The browser renderer must preserve the canonical 10 by 20 pixel cell geometry and use the bundled Commit Mono and Noto symbol/math fallback stack. Ordinary Unicode symbols belong in fallback fonts, not hand-drawn code. Render only terminal cell primitives such as solid blocks and structural bars geometrically. Cell geometry, attribute bits, and the block/bar glyph table are shared with the Drive PNG renderer through `opencode-drive/frame`; extend that module instead of hand-syncing constants.

The frame format is renderer-neutral. An SVG exporter should consume the same frame artifacts rather than changing capture.

## Variants

Variants are independent capture environments, not duplicated screen definitions.

```bash
bun run capture -- \
  --opencode /path/to/opencode \
  --revision v2~1 \
  --revision v2 \
  --theme opencode \
  --theme rosepine
```

Each variant records:

- A unique lowercase slug ID (derived from the theme and, when multiple revisions are captured, a commit-SHA prefix).
- The source checkout basename, resolved Git revision and ref, and commit timestamp.
- An optional OpenCode theme name.

Multiple capture sets run in separate Bun worker processes up to `--jobs` (default 3), each with its own `OpenCodeDriver` lifecycle. Within one set, the baseline and each lifecycle scenario run sequentially in isolated Drive runs; steps inside a scenario are sequential because later permission, question, subagent, and session states depend on earlier actions. Preserve deterministic manifest ordering regardless of execution concurrency.

The MVP displays one active variant at a time. In the viewer, left/right moves through flow steps and up/down changes the active variant. Do not add split comparison unless explicitly requested.

## Authored And Generated Files

Edit these by hand:

- `catalog/authored/taxonomies.ts`
- `catalog/authored/screens.ts`
- `catalog/authored/flows.ts`
- Capture scenario code and application source.

Generate, never hand-edit:

- `public/captures/**/*.frame.json`
- `public/drive-captures.json`
- `public/catalog.json`
- `dist/`

If OpenCode UI copy drifts, inspect the current target checkout and update exact markers. Do not paper over synchronization failures with large unconditional sleeps.

## Scope

- Annotations are URL-fragment/localStorage state only; GitHub remains the durable issue store. Do not add accounts, OAuth, uploads, or anonymous writes without an explicit product decision.
- OpenCode Drive is the generic published package in this monorepo (`packages/drive`); this app owns everything OpenCode-catalog-specific, and the package must not import the app.
- The catalog app is private and deployed only as internal developer tooling under `dev.opencode.ai/lab`.

## Verification

After capture or schema changes, run:

```bash
bun run generate
bun run typecheck
bun run test
bun run build
bunx oxlint src catalog scripts server.ts worker.ts
```

For UI changes, verify in a real browser at desktop and mobile widths:

- Every expected canvas loads without console errors.
- Intrinsic dimensions equal `cols * 10` by `rows * 20`.
- In the viewer, left/right moves through flow steps and up/down switches capture sets; outside the viewer, Shift+Up/Down switches capture sets.
- Plain up/down outside the viewer scrolls the page without changing screens or capture sets.
- The page has no horizontal overflow on mobile.

For protocol changes, also run the OpenCode simulation tests and the full OpenCode Drive test suite.

## Deployment

The catalog deploys to <https://dev.opencode.ai/lab/catalog> through `.github/workflows/deploy-catalog.yml`. The workflow runs automatically for relevant changes merged to `main` and can be triggered manually from GitHub Actions or with:

```bash
gh workflow run deploy-catalog.yml --ref main -R anomalyco/opencode-drive
```

The workflow validates Drive and the catalog before deploying. It requires the repository Actions secret `CLOUDFLARE_API_TOKEN`, scoped to edit Workers and routes in the Anomaly Cloudflare account. `wrangler.jsonc` pins that account; do not remove or replace the account ID with a secret.

After triggering a deployment, wait for the workflow and verify the live route:

```bash
gh run watch --exit-status -R anomalyco/opencode-drive
curl --fail --silent --show-error --output /dev/null https://dev.opencode.ai/lab/catalog
```

Do not deploy from a feature branch. For an exceptional local deployment, run `bun run deploy` from `apps/catalog` only after `bun run check`, and confirm `bunx wrangler whoami` has access to the Anomaly account.

## Dependencies

The catalog consumes OpenCode Drive as a Bun workspace dependency (`"opencode-drive": "workspace:*"`) and imports only its published entry points (`opencode-drive`, `opencode-drive/driver`, `opencode-drive/llm` for LLM outputs, `opencode-drive/client` for protocol schemas, and the browser-safe `opencode-drive/frame` for renderer geometry). Never import package-internal `src/` paths.
