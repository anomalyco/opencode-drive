import { defineScript, Llm } from "opencode-drive"
import * as Effect from "effect/Effect"
import * as Stream from "effect/Stream"

export default defineScript({
  launch: "manual",
  run: ({ server, artifacts, llm }) =>
    Effect.gen(function* () {
      yield* llm.serve(() => Stream.make(Llm.finish("stop")))
      const first = yield* server.launch().pipe(Effect.flip)
      const firstPid = yield* servicePid(artifacts)
      yield* waitUntilStopped(firstPid)

      const second = yield* server.launch().pipe(Effect.flip)
      const secondPid = yield* servicePid(artifacts)
      yield* waitUntilStopped(secondPid)

      const firstOperation = "_tag" in first && first._tag === "OpenCodeDriverError" ? first.operation : first._tag
      const secondOperation = "_tag" in second && second._tag === "OpenCodeDriverError" ? second.operation : second._tag
      if (firstOperation !== "opencode.connect" || secondOperation !== "opencode.connect")
        return yield* Effect.fail(
          new Error(`unexpected launch failures: ${firstOperation}, ${secondOperation}`),
        )
      if (firstPid === secondPid)
        return yield* Effect.fail(new Error("failed launch did not start a fresh server process"))

      yield* Effect.tryPromise(() =>
        Bun.write(
          `${artifacts}/failed-launch-retry.json`,
          JSON.stringify({ firstPid, secondPid }),
        ),
      )
    }),
})

const servicePid = (artifacts: string) =>
  Effect.tryPromise(() =>
    Bun.file(`${artifacts}/service.pid`).text().then(Number),
  )

const waitUntilStopped = (pid: number) =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < 100 && running(pid); attempt++)
      yield* Effect.sleep(10)
    if (running(pid))
      return yield* Effect.fail(new Error(`server process ${pid} is still running`))
  })

function running(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
