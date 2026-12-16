import { defineScript, Llm } from "opencode-drive"
import * as Effect from "effect/Effect"
import * as Stream from "effect/Stream"

export default defineScript({
  launch: "manual",
  run: ({ ui, server, tuis, artifacts, llm }) =>
    Effect.gen(function* () {
      if (ui !== null)
        return yield* Effect.fail(
          new Error("manual scripts must not receive a default UI"),
        )
      yield* llm.serve(() => Stream.make(Llm.finish("stop")))
      const tuiBeforeServer = yield* Effect.matchEffect(
        tuis.launch("too-early"),
        {
          onFailure: (error) => Effect.succeed(errorMessage(error)),
          onSuccess: () => Effect.succeed("unexpected success"),
        },
      )
      const opencode = yield* server.launch()
      const status = yield* opencode.server.info()
      const duplicateServer = yield* Effect.matchEffect(server.launch(), {
        onFailure: (error) => Effect.succeed(errorMessage(error)),
        onSuccess: () => Effect.succeed("unexpected success"),
      })
      const [alice, bob] = yield* Effect.all(
        [tuis.launch("alice"), tuis.launch("bob")],
        { concurrency: "unbounded" },
      )
      yield* alice.ui.submit("from alice")
      yield* bob.ui.submit("from bob")
      const [aliceMatches, bobMatches, aliceScreenshot, bobScreenshot, aliceFrame] =
        yield* Effect.all([
        alice.ui.matches("tui-alice"),
        bob.ui.matches("tui-bob"),
        alice.ui.screenshot("alice"),
        bob.ui.screenshot("bob"),
        alice.ui.capture(),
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
})

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}
