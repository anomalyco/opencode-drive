import { describe, expect, test } from "bun:test"
import { executableFlows, executableScenarios, executableStates } from "../scenarios"
import { catalogScenarioRuntime, catalogViewport } from "../scenarios/runtime"
import { shellLifecycleFlow } from "../scenarios/tools/shell-lifecycle"
import { subagentLifecycleFlow } from "../scenarios/subagents/subagent-lifecycle"
import { sessionTabsFlow } from "../scenarios/session-tabs"
import { patchSuccessFlow } from "../scenarios/tools/patch-success"
import { diffViewerFlow } from "../scenarios/review/diff-viewer"
import { flowGroups } from "./authored/flows"
import { screens } from "./authored/screens"

describe("catalog lifecycle scenarios", () => {
  test("registers canonical executable state addresses", () => {
    expect(shellLifecycleFlow.states.map((state) => state.address)).toEqual([
      "shell-lifecycle/thinking-streaming",
      "shell-lifecycle/shell-input-streaming",
      "shell-lifecycle/shell-output-streaming",
      "shell-lifecycle/shell-execute-succeeded",
      "shell-lifecycle/shell-execute-failed",
    ])
    expect(subagentLifecycleFlow.states.map((state) => state.address)).toEqual([
      "subagent-lifecycle/subagent-running",
      "subagent-lifecycle/subagent-panel-active",
      "subagent-lifecycle/subagent-completed",
      "subagent-lifecycle/subagent-panel-inactive",
      "subagent-lifecycle/shell-panel-empty",
      "subagent-lifecycle/shell-panel-running",
      "subagent-lifecycle/subagent-session",
    ])
    expect(sessionTabsFlow.states.map((state) => state.address)).toEqual([
      "session-tabs-lifecycle/session-tabs-running",
      "session-tabs-lifecycle/session-tabs-idle",
    ])
    expect(diffViewerFlow.states.map((state) => state.address)).toEqual([
      "diff-viewer-lifecycle/diff-viewer",
      "diff-viewer-lifecycle/diff-viewer-populated",
    ])
    expect(patchSuccessFlow.states.map((state) => state.address)).toContain(
      "patch-success-lifecycle/permission-fullscreen",
    )
    expect(executableFlows).toContain(shellLifecycleFlow)
    expect(executableFlows).toContain(subagentLifecycleFlow)
    expect(executableStates.map((state) => state.address)).toContain("shell-lifecycle/shell-execute-failed")
    expect(executableStates.map((state) => state.address)).toContain("subagent-lifecycle/subagent-session")
  })

  test("authors screens and replayable flows from executable scenarios", () => {
    const authored = Object.values(flowGroups).flatMap((group) => Object.entries(group.flows))
    for (const scenario of executableScenarios) {
      for (const state of scenario.states) {
        const authoredScreen = Object.entries(screens).find(([id]) => id === state.id)?.[1]
        expect(authoredScreen === state.metadata.screen).toBe(true)
      }
      expect(authored.find(([id]) => id === scenario.id)?.[1].replayable).toBe(true)
    }
    expect(flowGroups["tool-use"].flows["shell-lifecycle"].replayable).toBe(true)
    expect(flowGroups.subagents.flows["subagent-lifecycle"].replayable).toBe(true)
    expect(flowGroups["session-management"].flows["session-tabs-lifecycle"].replayable).toBe(true)
  })

  test("declares the one dynamic response-mode scenario", () => {
    expect(
      executableScenarios.filter((scenario) => scenario.llmMode === "serve").map((scenario) => scenario.id),
    ).toEqual(["subagent-lifecycle"])
  })

  test("isolates scenarios that cannot safely reset their TUI client", () => {
    expect(
      executableScenarios.filter((scenario) => scenario.clientIsolation === "isolated").map((scenario) => scenario.id),
    ).toEqual([
      "assistant-lifecycle",
      "question-lifecycle",
      "read-file-lifecycle",
      "session-tabs-lifecycle",
      "diff-viewer-lifecycle",
    ])
  })

  test("builds the shared capture and reproduce host runtime", () => {
    const runtime = catalogScenarioRuntime({ opencode: "/tmp/opencode", theme: "rosepine" })
    expect(runtime.opencode).toEqual({ dev: "/tmp/opencode" })
    expect(runtime.replay).toBe(false)
    expect(Object.keys(runtime.hosts).sort()).toEqual(["llm", "shell", "tui", "websearch"])
    expect(runtime.hosts.tui.open).toBe("auto")
    expect(runtime.hosts.tui.meta).toMatchObject({ viewport: catalogViewport })
    expect(runtime.hosts.llm.kind).toBe("service")
    expect(runtime.hosts.shell.kind).toBe("tool")
    expect(runtime.hosts.websearch.kind).toBe("tool")
    expect(runtime.project?.files).toMatchObject({
      "fixture.txt": "before\n",
      "src/ledger.ts": expect.stringContaining("total"),
    })
    expect(runtime.tuiConfig).toEqual({ theme: { name: "rosepine" } })
    expect(catalogScenarioRuntime({ opencode: "/tmp/opencode", git: true }).project).toMatchObject({
      git: true,
      files: { ".gitignore": ".opencode/\n" },
    })
  })

  test("declares a single manual tui host for lifecycle capture runs", () => {
    const runtime = catalogScenarioRuntime({ opencode: "/tmp/opencode", manualTui: true })
    expect(Object.keys(runtime.hosts).sort()).toEqual(["llm", "shell", "tui", "websearch"])
    expect(runtime.hosts.tui.open).toBe("manual")
    expect(runtime.hosts.tui.meta).toMatchObject({ viewport: catalogViewport })
  })
})
