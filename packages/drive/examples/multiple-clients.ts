import { Effect, Stream } from "effect"
import { Llm, OpenCodeDriver, llm, tui } from "opencode-drive"

export default OpenCodeDriver.use(
  {
    hosts: {
      alice: tui({ open: "manual", recording: true }),
      bob: tui({ open: "manual", recording: true }),
      llm: llm(),
    },
  },
  ({ act, hosts }) =>
    Effect.gen(function* () {
      yield* hosts.llm.serve((_request, index) =>
        Stream.make(Llm.text(`Response for request ${index + 1}`)),
      )

      yield* Effect.all(
        [
          act({ host: "env", op: "start", args: { host: "alice" } }),
          act({ host: "env", op: "start", args: { host: "bob" } }),
        ],
        { concurrency: "unbounded" },
      )

      yield* Effect.all(
        [
          hosts.alice.submit("Reply to Alice"),
          hosts.bob.submit("Reply to Bob"),
        ],
        { concurrency: "unbounded" },
      )
      yield* Effect.all(
        [
          hosts.alice.screenshot("multiple-clients-alice-submitted"),
          hosts.bob.screenshot("multiple-clients-bob-submitted"),
        ],
        { concurrency: "unbounded" },
      )
      yield* Effect.all(
        [
          hosts.alice.waitFor("Response for request", { timeout: 30_000 }),
          hosts.bob.waitFor("Response for request", { timeout: 30_000 }),
        ],
        { concurrency: "unbounded" },
      )

      yield* Effect.all(
        [
          hosts.alice.screenshot("multiple-clients-alice-complete"),
          hosts.bob.screenshot("multiple-clients-bob-complete"),
        ],
        { concurrency: "unbounded" },
      )

      yield* act({ host: "env", op: "stop", args: { host: "server" } })
      yield* Effect.sleep(500)
      yield* Effect.all(
        [
          hosts.alice.screenshot("multiple-clients-alice-server-stopped"),
          hosts.bob.screenshot("multiple-clients-bob-server-stopped"),
        ],
        { concurrency: "unbounded" },
      )

      yield* act({ host: "env", op: "start", args: { host: "server" } })
      yield* Effect.sleep(1000)
      yield* Effect.all(
        [
          hosts.alice.screenshot("multiple-clients-alice-server-relaunched"),
          hosts.bob.screenshot("multiple-clients-bob-server-relaunched"),
        ],
        { concurrency: "unbounded" },
      )
    }),
)
