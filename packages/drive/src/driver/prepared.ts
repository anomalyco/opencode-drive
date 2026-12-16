import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as OpenCodeInstance from "../instance/runtime.js"
import * as SimulationConnector from "../simulation/connector.js"
import { error, type OpenCodeDriverError } from "./error.js"
import type {
  LlmControllerError,
  LlmSettlementError,
} from "./llm-controller.js"
import type * as LlmController from "./llm-controller.js"
import * as OpenCodeNetwork from "./network.js"
import * as OpenCodeServer from "./server.js"
import * as SharedEffect from "./shared.js"
import type * as OpenCodeUi from "./ui.js"
import { decodeRunReport, type RunReport } from "./report.js"

export interface Options {
  readonly artifactsRetained?: boolean
  readonly compatibility?: SimulationConnector.CompatibilityPolicy
  readonly llm?: LlmController.Options
}

export interface Prepared {
  readonly llmController: OpenCodeServer.Server["llm"]
  readonly network: OpenCodeNetwork.Network
  readonly tools: OpenCodeServer.Server["tools"]
  readonly server: Pick<OpenCodeServer.Server, "launch" | "kill">
  readonly artifacts: string
  readonly directory: string
  readonly environment: Readonly<Record<string, string>>
  readonly settle: () => Effect.Effect<
    RunReport,
    | LlmControllerError
    | LlmSettlementError
    | OpenCodeDriverError
    | OpenCodeUi.OperationError
  >
  readonly failure: Effect.Effect<never, LlmControllerError | OpenCodeDriverError>
}

export const makeWithServices = Effect.fn("OpenCodeDriver.makePreparedWithServices")(
  function* (
    instance: OpenCodeInstance.Instance,
    options: Options,
  ) {
    const server = yield* OpenCodeServer.make({
      instance,
      target: {
        compatibility: options.compatibility,
      },
      ...(options.llm === undefined ? {} : { llm: options.llm }),
    })
    const network = OpenCodeNetwork.make(instance.network)
    const complete = Effect.gen(function* () {
      const llm = yield* Effect.exit(server.llm.settle())
      const tools = yield* Effect.exit(
        server.settleTools.pipe(
          Effect.mapError((cause) => error("tools.settle", cause)),
        ),
      )
      const shutdown = yield* Effect.exit(server.llm.shutdown())
      const settled = Exit.asVoidAll([llm, tools, shutdown])
      if (Exit.isFailure(settled)) return yield* Effect.failCause(settled.cause)
      const compatibility = yield* server.compatibility
      const report = yield* decodeRunReport({
        artifacts: instance.artifacts,
        retained: options.artifactsRetained ?? true,
        recordings: [],
        compatibility,
      }).pipe(
        Effect.mapError((cause) => error("report.make", cause)),
      )
      return report
    })
    const settle = yield* SharedEffect.make(complete)
    yield* Effect.addFinalizer(() => server.llm.shutdown())
    return {
      llmController: server.llm,
      network,
      tools: server.tools,
      server,
      artifacts: instance.artifacts,
      directory: instance.directory,
      environment: instance.environment,
      settle: () => settle,
      failure: server.failure,
    } satisfies Prepared
  },
)
