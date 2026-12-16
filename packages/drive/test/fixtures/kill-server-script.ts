import { Llm, OpenCodeDriver, llm, tui } from "opencode-drive"
import * as Effect from "effect/Effect"
import * as Stream from "effect/Stream"

export default OpenCodeDriver.use(
  {
    keepArtifacts: true,
    hosts: {
      alice: tui({ open: "manual", recording: true }),
      bob: tui({ open: "manual", recording: true }),
      llm: llm(),
    },
  },
  ({ act, artifacts, hosts }) =>
    Effect.gen(function* () {
      yield* hosts.llm.serve(() => Stream.make(Llm.finish("stop")))
      const firstServer = Number(
        yield* Effect.tryPromise(() =>
          Bun.file(`${artifacts}/service.pid`).text(),
        ),
      )
      yield* Effect.all(
        [
          act({ host: "env", op: "start", args: { host: "alice" } }),
          act({ host: "env", op: "start", args: { host: "bob" } }),
        ],
        { concurrency: "unbounded" },
      )

      yield* act({ host: "env", op: "stop", args: { host: "server" } })
      for (let attempt = 0; attempt < 100 && running(firstServer); attempt++)
        yield* Effect.sleep(10)
      if (running(firstServer))
        return yield* Effect.fail(new Error("the first server is still running"))

      yield* act({ host: "env", op: "start", args: { host: "server" } })
      const secondServer = Number(
        yield* Effect.tryPromise(() =>
          Bun.file(`${artifacts}/service.pid`).text(),
        ),
      )
      if (secondServer === firstServer)
        return yield* Effect.fail(new Error("the server was not relaunched"))

      const recording = hosts.alice.recording
      if (recording === undefined)
        return yield* Effect.fail(new Error("alice recording was not configured"))
      const aliceRecording = yield* recording.finish()
      yield* act({ host: "env", op: "stop", args: { host: "alice" } })
      yield* act({ host: "env", op: "start", args: { host: "alice" } })
      yield* act({ host: "env", op: "stop", args: { host: "alice" } })
      yield* act({ host: "env", op: "stop", args: { host: "server" } })

      yield* Effect.tryPromise(() =>
        Bun.write(
          `${artifacts}/kill-server-result.json`,
          JSON.stringify({ firstServer, secondServer, aliceRecording }),
        ),
      )
    }),
)

function running(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
