import { Effect } from "effect"
import { OpenCodeDriver } from "../../src/index.js"

export default OpenCodeDriver.use(
  {
    hosts: {},
  },
  () => Effect.never,
)
