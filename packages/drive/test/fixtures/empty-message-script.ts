import { OpenCodeDriver } from "opencode-drive"
import * as Effect from "effect/Effect"

export default OpenCodeDriver.use(
  {
    hosts: {},
  },
  () => Effect.fail(new Error("", { cause: new Error("schema mismatch") })),
)
