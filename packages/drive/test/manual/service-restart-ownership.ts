import { Llm, OpenCodeDriver, llm, tui } from "../../src/index.js"
import { Config, Effect, Option, Schedule, Schema, Stream } from "effect"

const Registration = Schema.Struct({ pid: Schema.Number, url: Schema.String })
const decodeRegistration = Schema.decodeUnknownEffect(Schema.fromJsonString(Registration))

export default OpenCodeDriver.use(
  {
    opencode: { dev: process.env.OPENCODE_DEV },
    hosts: {
      ownership: tui({ open: "manual" }),
      llm: llm(),
    },
  },
  ({ act, hosts, opencode, artifacts }) =>
    Effect.gen(function* () {
      const cycles = yield* Config.Int("OPENCODE_DRIVE_RESTART_CYCLES").pipe(Config.withDefault(1))
      const outage = yield* Config.Int("OPENCODE_DRIVE_RESTART_GATE_MS").pipe(Config.withDefault(10_000))
      const registration = Effect.tryPromise(() =>
        Bun.file(`${artifacts}/home/.local/state/opencode/service-local.json`).text(),
      ).pipe(Effect.flatMap(decodeRegistration), Effect.option)
      const evidence: Array<unknown> = []
      const save = () =>
        Effect.promise(() => Bun.write(`${artifacts}/restart-ownership.json`, JSON.stringify(evidence, null, 2)))
      const original = opencode
      const initial = yield* original.server.info()
      let response = "restart-ownership-ready"
      yield* hosts.llm.serve(() => Stream.make(Llm.text(response)))
      yield* act({ host: "env", op: "start", args: { host: "ownership" } })
      yield* hosts.ownership.submit("Establish the restart ownership fixture")
      yield* hosts.ownership.waitFor("restart-ownership-ready")

      yield* Effect.forEach(
        Array.from({ length: cycles }, (_, index) => index),
        (cycle) =>
          Effect.gen(function* () {
            const before = yield* original.server.info()
            const registered = yield* registration
            yield* act({ host: "env", op: "stop", args: { host: "server" } })
            yield* hosts.ownership.waitFor("Connection lost", { timeout: 5_000 })
            // Hold the Drive replacement at a known boundary while reconnects run.
            const elected = yield* registration.pipe(
              Effect.filterOrFail((value) => Option.isSome(value) && value.value.pid !== before.pid),
              Effect.retry(Schedule.spaced(50)),
              Effect.timeoutOption(outage),
            )
            if (Option.isSome(elected)) {
              evidence.push({
                cycle,
                phase: "owned-server-down",
                before,
                registered,
                elected: elected.value,
              })
              yield* save()
              return yield* Effect.fail(new Error("TUI elected a replacement while the script server was stopped"))
            }
            yield* act({ host: "env", op: "start", args: { host: "server" } })
            const current = yield* original.server.info()
            const oldClient = yield* original.server.info()
            const after = yield* registration
            evidence.push({
              cycle,
              before,
              registered,
              current,
              oldClient,
              after,
            })
            yield* save()
            if (current.pid === before.pid || oldClient.pid !== current.pid)
              return yield* Effect.fail(new Error("SDK did not reach the owned replacement server"))
            if (Option.isNone(registered) || Option.isNone(after) || registered.value.url !== after.value.url)
              return yield* Effect.fail(new Error("script server endpoint changed across restart"))
            yield* hosts.ownership.waitFor((state) => state.focused.editor, {
              timeout: 20_000,
            })
            response = `owned-replacement-${cycle}`
            yield* hosts.ownership.submit(`Verify owned replacement ${cycle}`)
            yield* hosts.ownership.waitFor(response)
          }),
      )
      console.log(
        JSON.stringify({
          verdict: "pass",
          cycles,
          outage,
          initialPID: initial.pid,
          evidence,
        }),
      )
    }),
)
