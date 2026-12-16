import { OpenCodeDriver, Llm, llm, tui } from "opencode-drive"
import * as Effect from "effect/Effect"
import * as Stream from "effect/Stream"

export default OpenCodeDriver.use(
  {
    keepArtifacts: true,
    hosts: {
      alice: tui({ open: "manual" }),
      bob: tui({ open: "manual" }),
      llm: llm(),
    },
  },
  ({ act, artifacts, hosts, opencode }) =>
    Effect.gen(function* () {
      yield* hosts.llm.serve(() => Stream.make(Llm.finish("stop")))
      yield* act({ host: "env", op: "stop", args: { host: "server" } })
      const tuiBeforeServer = yield* Effect.matchEffect(
        act({ host: "env", op: "start", args: { host: "alice" } }),
        {
          onFailure: (error) => Effect.succeed(errorMessage(error)),
          onSuccess: () => Effect.succeed("unexpected success"),
        },
      )
      yield* act({ host: "env", op: "start", args: { host: "server" } })
      const status = yield* opencode.server.info()
      const duplicateServer = yield* Effect.matchEffect(
        act({ host: "env", op: "start", args: { host: "server" } }),
        {
          onFailure: (error) => Effect.succeed(errorMessage(error)),
          onSuccess: () => Effect.succeed("unexpected success"),
        },
      )
      yield* Effect.all(
        [
          act({ host: "env", op: "start", args: { host: "alice" } }),
          act({ host: "env", op: "start", args: { host: "bob" } }),
        ],
        { concurrency: "unbounded" },
      )
      yield* hosts.alice.submit("from alice")
      yield* hosts.bob.submit("from bob")
      const [aliceMatches, bobMatches, aliceScreenshot, bobScreenshot, aliceFrame] =
        yield* Effect.all([
          hosts.alice.matches("tui-alice"),
          hosts.bob.matches("tui-bob"),
          hosts.alice.screenshot("alice"),
          hosts.bob.screenshot("bob"),
          hosts.alice.capture(),
        ], { concurrency: "unbounded" })
      yield* Effect.tryPromise(() =>
        Bun.write(
          `${artifacts}/manual-clients.json`,
          JSON.stringify({
            aliceMatches,
            aliceFrame: { cols: aliceFrame.cols, rows: aliceFrame.rows },
            bobMatches,
            apiVersion: status.version,
            tuiBeforeServer,
            duplicateServer,
            aliceScreenshot,
            bobScreenshot,
          }),
        ),
      )
    }),
)

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}
