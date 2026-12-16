import { Effect } from "effect"
import * as Llm from "opencode-drive/llm"
import { defineExecutableFlow } from "../../catalog/flow"
import { taxonomies } from "../../catalog/authored/taxonomies"

export const assistantLifecycleFlow = defineExecutableFlow(
  taxonomies,
  {
    id: "assistant-lifecycle",
    title: "Assistant response lifecycle",
    group: { id: "responses", label: "Responses" },
    description: "Observe assistant text while it streams, succeeds, fails, and is interrupted.",
  },
  ({ state, program }) => {
    const succeeded = state("assistant-response-succeeded", {
      screen: {
        title: "Assistant response succeeded",
        category: "session",
        screenLabels: ["question-response"],
        uiElements: ["transcript", "confirmation"],
        surfaces: "inline",
        patterns: "status",
        features: ["assistant", "response"],
        states: "success",
      },
      step: { title: "Response succeeds" },
    })
    const failed = state("assistant-response-failed", {
      screen: {
        title: "Assistant response failed",
        category: "session",
        screenLabels: ["question-response", "error-recovery"],
        uiElements: ["transcript", "error-report"],
        surfaces: "inline",
        patterns: "error-report",
        features: ["assistant", "response"],
        states: "error",
      },
      step: { title: "Response fails" },
    })
    const interrupted = state("assistant-response-interrupted", {
      screen: {
        title: "Assistant response interrupted",
        category: "session",
        screenLabels: ["question-response", "error-recovery"],
        uiElements: ["transcript", "status-indicator"],
        surfaces: "inline",
        patterns: "status",
        features: ["assistant", "response"],
        states: "error",
      },
      step: { title: "Response is interrupted" },
    })

    return program([succeeded, failed, interrupted], ({ hosts, checkpoint }) =>
      Effect.gen(function* () {
        yield* hosts.llm.queue(Llm.text("This assistant response completes successfully."))
        yield* hosts.tui.submit("Show a successful streaming assistant response.")
        yield* hosts.tui.waitFor("completes successfully.", { timeout: 15_000 })
        yield* checkpoint(succeeded)

        yield* hosts.llm.queue(
          Llm.text("This response starts but the simulated provider disconnects.", { delay: 40, chunkSize: 8 }),
          Llm.disconnect(),
        )
        yield* hosts.tui.submit("Show a failed assistant response.")
        yield* hosts.tui.waitFor("simulated provider disconnects", { timeout: 15_000 })
        yield* Effect.sleep(1_000)
        yield* checkpoint(failed)

        yield* hosts.llm.queue(
          Llm.text("This response remains active until the user interrupts it."),
          Llm.pause(30_000),
        )
        yield* hosts.tui.submit("Show an interrupted assistant response.")
        yield* hosts.tui.waitFor("remains active until", { timeout: 15_000 })
        yield* hosts.tui.press("escape")
        yield* hosts.tui.press("escape")
        yield* hosts.tui.waitFor("interrupted", { timeout: 15_000 })
        yield* checkpoint(interrupted)
      }),
    )
  },
)
