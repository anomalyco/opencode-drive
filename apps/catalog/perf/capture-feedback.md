# Capture Feedback Performance

## Goal

Minimize edit-to-feedback latency for one catalog flow while preserving an isolated, reproducible full capture.

## Benchmark

```sh
bun run bench:capture-flow
```

The benchmark performs one warmup and seven measured runs. It defaults to `search-lifecycle`, revision `HEAD`, and a sibling `opencode` checkout; pass `<flow> <revision> <opencode>` after `--` to target another checkout. The baseline below used revision `5d5b33f195cc`.

## Metrics

- Primary: `capture_flow_total_median_ms`
- Secondary: `capture_flow_prepare_median_ms`, `capture_flow_total_mad_ms`, `capture_flow_total_best_ms`, and `capture_flow_total_worst_ms`

## Baseline

Cold targeted capture before cache reuse:

- Preparation: 24,261 ms
- Total: 48,642 ms

The previous full-catalog-only workflow also replayed the baseline and every preceding flow before reporting a late failure, so it had no bounded per-flow feedback metric.

## Hypotheses

1. Reusing a revision-keyed immutable worktree removes repeated checkout and install cost.
2. Staging frames outside `public` prevents failed experiments from contaminating authoritative artifacts.
3. Isolating each lifecycle scenario in its own Drive run avoids cross-scenario client/server state; parallel variant workers (`--jobs`) recover wall time across sets.

## Experiments

### Revision-keyed worktree cache

- Before: 48,642 ms cold targeted capture; 24,261 ms preparation
- After: 15,448 ms warm targeted median; 102 ms preparation median
- Spread: 4,077 ms MAD; 11,371 ms best; 22,619 ms worst
- Decision: keep

The cache removes repeated checkout and dependency installation while retaining the exact resolved commit. `--fresh` remains available to deliberately rebuild the prepared checkout.

### Scenario process isolation

- Pre-v3: nine OpenCode server/TUI lifecycles for the baseline and eight lifecycle scenarios, reduced to two by grouping scenarios by the Drive controller's `queue` and `serve` response modes (88,910 ms full 60-state capture; approximately 40,100 ms scenario execution).
- Current v3: full capture runs the baseline and each lifecycle scenario in its own `OpenCodeDriver` process, with a fresh TUI started and stopped via `env` acts per scenario; scenarios stay sequential inside a set.
- Decision: retired the shared-process grouping in v3 to isolate each scenario's server, TUI, LLM controller, and tool state. Multi-set captures recover throughput with process-isolated workers (`--jobs`, default 3).

### Staged publication

- Before: failed runs wrote partial and orphaned frames directly into `public/captures`
- After: full runs write to a unique staging tree and replace revision directories only after all scenarios pass
- Decision: keep for correctness; it does not target the latency metric

### Scenario client isolation

- Pre-v3: 150,825 ms with one fresh TUI client per scenario, improved to 142,652 ms (5.4%) by sharing one client for reset-safe queue scenarios and isolating assistant interruption and read permission.
- Current v3: every lifecycle scenario starts and stops its own manual `tui` host via `env` acts in its own Drive run, so shared-client pooling is no longer active.
- Decision: keep full per-scenario isolation; the next pooling candidates require weakening explicit lifecycle guarantees for a small projected gain, so optimization stops here.

## Dead Ends

- Repeated full capture after each marker edit recreated and reinstalled the same revision.
- A manually prepared `/tmp` worktree reused Bun install metadata without creating complete local dependency links.
