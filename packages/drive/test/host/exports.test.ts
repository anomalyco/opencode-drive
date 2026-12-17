import { describe, expect, expectTypeOf, it } from "@effect/vitest"
import packageJson from "../../package.json" with { type: "json" }
import * as Client from "../../src/client/index.js"
import * as Driver from "../../src/driver/index.js"
import * as Root from "../../src/index.js"
import * as Errors from "../../src/errors.js"
import * as Replay from "../../src/replay/index.js"
import type {
  Host,
  HostError,
  Hosts,
  HostsContext,
  HostsDriver,
  HostsError,
  HostsSettleError,
} from "../../src/driver/index.js"

describe("public exports", () => {
  it("exports driver errors, host helpers and legacy client ports", () => {
    expect(Driver.LlmCallError).toBe(Errors.LlmCallError)
    expect("defineScript" in Root).toBe(false)
    expect("defineScript" in Driver).toBe(false)
    expect(Root.LlmCallError).toBe(Driver.LlmCallError)
    expect(Driver.HostError).toBe(Root.HostError)
    expect(Driver.tui).toBe(Root.tui)
    expect(Driver.gui).toBe(Root.gui)
    expect(Driver.llm).toBe(Root.llm)
    expect(Driver.tool).toBe(Root.tool)
    expect(Client.defaultPort).toBe(40900)
    expect(Client.defaultBackendPort).toBe(40950)
  })

  it("exports the complete error surface from Errors, the root entry and the driver entry", () => {
    expect(Errors.HostError).toBe(Root.HostError)
    expect(Errors.UiScreenshotError).toBe(Driver.UiScreenshotError)
    expect(Errors.SimulationConnectionError).toBe(Driver.SimulationConnectionError)
    expect(Errors.LlmSettlementError).toBe(Driver.LlmSettlementError)
    expect(Errors.ReplayStoreError).toBe(Replay.ReplayStoreError)
    for (const name of [
      "FileSystemError",
      "HostError",
      "LlmCallError",
      "LlmControllerError",
      "LlmModeError",
      "LlmSettlementError",
      "OpenCodeDriverError",
      "ReplayArchiveError",
      "ReplayStoreError",
      "RpcClientError",
      "RuneLaunchError",
      "SimulationCompatibilityError",
      "SimulationConnectionError",
      "SimulationRequestError",
      "ToolControlError",
      "ToolFailure",
      "ToolLifecycleError",
      "UiCapabilityError",
      "UiElementAmbiguousError",
      "UiNodeAmbiguousError",
      "UiPredicateError",
      "UiPressError",
      "UiScreenshotError",
      "UiTimeoutError",
      "UiWaitOptionsError",
      "UiWaitTimeoutError",
    ] as const) {
      expect((Root as Record<string, unknown>)[name]).toBe(
        (Errors as Record<string, unknown>)[name],
      )
      expect((Driver as Record<string, unknown>)[name]).toBe(
        (Errors as Record<string, unknown>)[name],
      )
    }
  })

  it("uses unprefixed v3 tags for tool errors and keeps Tool namespace aliases", () => {
    expect(Errors.ToolFailure).toBe(Root.Tool.Failure)
    expect(Errors.ToolControlError).toBe(Root.Tool.ControlError)
    expect(Errors.ToolLifecycleError).toBe(Root.Tool.LifecycleError)
    expect(Driver.ToolFailure).toBe(Root.Tool.Failure)
    expect(Driver.ToolControlError).toBe(Root.Tool.ControlError)
    expect(Driver.ToolLifecycleError).toBe(Root.Tool.LifecycleError)
    expect(new Errors.ToolFailure({ message: "failed" })._tag).toBe("ToolFailure")
    expect(
      new Errors.ToolControlError({
        operation: "take",
        reason: "controller-closed",
        name: "shell",
        message: "closed",
      })._tag,
    ).toBe("ToolControlError")
    expect(
      new Errors.ToolLifecycleError({
        operation: "take",
        reason: "controller-closed",
        message: "closed",
      })._tag,
    ).toBe("ToolLifecycleError")
  })

  it("does not export internal or dead symbols from entry points", () => {
    for (const name of [
      "TuiLaunchError",
      "GuiInstance",
      "LlmInstance",
      "TuiInstance",
      "ToolInstance",
      "BoundToolHosts",
      "ToolHostCoordinator",
      "HostRecordingHandle",
      "RunnerOptions",
      "LifecycleKeys",
      "TuiRecording",
    ]) {
      expect(name in Root).toBe(false)
    }
    for (const name of ["TuiLaunchError", "RunnerOptions"]) {
      expect(name in Driver).toBe(false)
    }
  })

  it("ships every public entry and root source file in the package", () => {
    const files = packageJson.files
    const included = (relative: string) =>
      files.some((entry) => relative === entry || relative.startsWith(entry + "/"))
    expect(included("src/errors.ts")).toBe(true)
    expect(included("src/index.ts")).toBe(true)
    for (const target of Object.values(packageJson.exports)) {
      expect(included(target.replace(/^\.\//, ""))).toBe(true)
    }
  })

  it("types host errors and contracts from the driver entry", () => {
    expectTypeOf<HostError>().toExtend<HostError>()
    expectTypeOf<Hosts>().toBeObject()
    expectTypeOf<HostsContext<Hosts>>().toBeObject()
    expectTypeOf<HostsDriver<Hosts>>().toBeObject()
    expectTypeOf<Root.HostsOptions<Hosts>>().toExtend<Driver.Options<Hosts>>()
    expectTypeOf<Root.Options<Hosts>>().toExtend<Driver.HostsOptions<Hosts>>()
    expectTypeOf<HostsError>().not.toBeNever()
    expectTypeOf<HostsSettleError>().not.toBeNever()
    expectTypeOf<Host<unknown, Record<never, never>, Record<never, never>, Record<never, never>>>().toBeObject()
  })
})
