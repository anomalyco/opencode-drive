import { Effect } from "effect"

// Expected failure: run the actual recovery/resend probes, but make their
// model emit the visible completion marker followed by a terminal filter.
// Idleness and a stable screen must not let this become a passing probe.
const scenario = process.env.OPENCODE_DRIVE_GUARD_CASE ?? "form"
if (scenario !== "form" && scenario !== "reconnect") throw new Error("unknown guard case")

process.env.OPENCODE_DRIVE_GUARD_MARKER =
  scenario === "form" ? "restart-form-recovery-complete" : "SECOND_DONE"

const target =
  scenario === "form"
    ? "./tui-regressions/pending-form-restart.js"
    : "./tui-regressions/reconnect-modal-submit.js"
const module: { readonly default: Effect.Effect<unknown, unknown, never> } =
  await import(target)
void Effect

export default module.default
