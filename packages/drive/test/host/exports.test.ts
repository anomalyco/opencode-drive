import { describe, expect, expectTypeOf, it } from "@effect/vitest"
import * as Client from "../../src/client/index.js"
import * as Driver from "../../src/driver/index.js"
import * as Root from "../../src/index.js"
import * as Errors from "../../src/errors.js"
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
    expect(Client.defaultPort).toBe(40900)
    expect(Client.defaultBackendPort).toBe(40950)
  })

  it("types host errors and contracts from the driver entry", () => {
    expectTypeOf<HostError>().toExtend<HostError>()
    expectTypeOf<Hosts>().toBeObject()
    expectTypeOf<HostsContext<Hosts>>().toBeObject()
    expectTypeOf<HostsDriver<Hosts>>().toBeObject()
    expectTypeOf<HostsError>().not.toBeNever()
    expectTypeOf<HostsSettleError>().not.toBeNever()
    expectTypeOf<Host<unknown, Record<never, never>, Record<never, never>, Record<never, never>>>().toBeObject()
  })
})
