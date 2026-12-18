import * as Effect from "effect/Effect"
import type * as Scope from "effect/Scope"
import * as Schema from "effect/Schema"
import type { Frontend, Terminal } from "../client/protocol.js"
import type { OpenCodeDriverError } from "../driver/error.js"
import type * as LlmController from "../driver/llm-controller.js"
import type { NetworkConditions } from "../driver/network.js"
import type * as OpenCodeSdk from "../driver/opencode.js"
import type { RunReport } from "../driver/report.js"
import type { ExportKind } from "../driver/runner-options.js"
import type * as OpenCodeUi from "../driver/ui.js"
import type { ReplayStoreError } from "../replay/store.js"
import type * as OpenCodeInstance from "../instance/runtime.js"
import type { ProjectFileSystem } from "../project.js"
import type {
  CompatibilityPolicy,
  EndpointCompatibility,
  SimulationCompatibilityError,
} from "../simulation/connector.js"

export type OpMap = Record<string, { readonly args?: unknown; readonly reply: unknown }>

export type Observation =
  | { readonly kind: "terminal"; readonly frame: Terminal.CapturedFrame }
  | { readonly kind: "image"; readonly png: Uint8Array; readonly snapshot?: Frontend.SemanticSnapshot }

export class HostError extends Schema.TaggedError<HostError>()("HostError", {
  host: Schema.String,
  reason: Schema.Literals(["not-open", "unknown-op", "not-lifecycle", "already-open", "start-failed"]),
  message: Schema.String,
}) {}

export interface PrepareContext {
  /** Mutable merged OpenCode config (plugins etc.). */
  readonly config: Record<string, unknown>
  readonly hostId: string
}

export interface HostRecordingResult {
  readonly path: string
  readonly durationMs?: number
  readonly trimmedStartMs?: number
}

export interface HostRecordingHandle {
  readonly path: string
  readonly timeline?: string
  readonly mime?: string
  /** Replay recorder video-generation start marker, set when recording begins. */
  readonly tStartNs?: string
  /** Known when finish() completes, so the replay video can carry exact duration. */
  durationMs?: number
  readonly finish: () => Effect.Effect<HostRecordingResult | string, unknown>
}

export interface UnexpectedHostExit {
  readonly hostId: string
  /** Human-readable host process label, e.g. "OpenCode TUI" or "Rune desktop". */
  readonly kindLabel: string
  readonly status: number
  /** Captured stderr tail, when the host process wrote one. */
  readonly detail?: string
}

export interface HostContext {
  readonly hostId: string
  readonly instance: OpenCodeInstance.Instance
  /** Per-host directory: <artifacts>/hosts/<hostId>/ */
  readonly directory: string
  readonly compatibility: CompatibilityPolicy
  readonly llm: LlmController.Controller
  readonly recorder: StepRecorder
  /** Run-level exports selected for this run (for hosts that can record video). */
  readonly exports: ReadonlyArray<ExportKind>
  /**
   * Marks the instant this host's video recording began on the replay
   * recorder's monotonic clock, returning that generation's tStartNs so the
   * finished video can be matched back to observations from this generation.
   */
  readonly markVideoStart?: () => Effect.Effect<string, ReplayStoreError>
  /** Records an endpoint compatibility for RunReport.compatibility. */
  readonly reportCompatibility?: (compatibility: EndpointCompatibility) => void
  /** Keeps a recording across host stops so RunReport.recordings includes it. */
  readonly addRecording?: (recording: HostRecordingHandle) => void
  /** Reports a host process that exited without being stopped; fails the run. */
  readonly reportUnexpectedExit?: (exit: UnexpectedHostExit) => Effect.Effect<void>
}

export interface Host<
  Instance,
  Ops extends OpMap,
  Queries,
  Helpers,
  Open extends "auto" | "manual" = "auto",
  E = never,
> {
  readonly kind: string
  readonly surface?: "terminal" | "image"
  readonly open: Open
  readonly meta?: Record<string, unknown>
  readonly lifecycle: boolean
  /**
   * Ops recorded by the host itself as background steps (reserve/complete)
   * rather than a foreground recorder step.
   */
  readonly backgroundOps?: ReadonlyArray<string>
  prepare?(ctx: PrepareContext): Effect.Effect<void>
  start(ctx: HostContext): Effect.Effect<Instance, HostError, Scope.Scope>
  act<K extends keyof Ops & string>(
    i: Instance,
    op: K,
    args: Ops[K]["args"],
  ): Effect.Effect<Ops[K]["reply"], E>
  /**
   * Enriches the recorded action arguments for a foreground step before it
   * starts (for example, resolved click/focus element identity). Failures keep
   * the original recorded arguments.
   */
  refineAction?(
    i: Instance,
    op: string,
    args: unknown,
  ): Effect.Effect<unknown, unknown>
  observe?(i: Instance): Effect.Effect<Observation, unknown>
  stop(i: Instance): Effect.Effect<void>
  queries(i: Instance, ctx: QueryContext): Queries
  helpers(this: void, act: BoundAct<Ops, E>): Helpers
}

export type BoundAct<Ops extends OpMap, E> = <K extends keyof Ops & string>(
  op: K,
  ...args: Ops[K]["args"] extends undefined ? [] : [Ops[K]["args"]]
) => Effect.Effect<Ops[K]["reply"], E | HostError>

export interface QueryContext {
  readonly settled: (description: string) => Effect.Effect<void, ReplayStoreError>
}

export interface RecordedAction {
  readonly host: string
  readonly op: string
  readonly args?: unknown
}
export interface StepHandle {
  readonly index: number
}

export interface StepRecorder {
  register(
    hostId: string,
    host: {
      readonly kind: string
      readonly surface?: "terminal" | "image"
      readonly meta?: unknown
    },
    observe?: Effect.Effect<Observation, unknown>,
  ): Effect.Effect<void>
  unregister(hostId: string): Effect.Effect<void>
  step<A, E>(
    action: RecordedAction,
    apply: Effect.Effect<A, E>,
  ): Effect.Effect<A, E>
  reserve(action: RecordedAction): Effect.Effect<StepHandle>
  complete(
    handle: StepHandle,
    update: {
      readonly args?: unknown
      readonly status?: string
      readonly error?: unknown
      readonly meta?: Record<string, unknown>
    },
  ): Effect.Effect<void>
  settled(description: string): Effect.Effect<void>
  event(event: {
    readonly host: string
    readonly name: string
    readonly data?: unknown
  }): Effect.Effect<void>
}

export const noopRecorder: StepRecorder = {
  register: () => Effect.void,
  unregister: () => Effect.void,
  step: (_action, apply) => apply,
  reserve: () => Effect.succeed({ index: -1 }),
  complete: () => Effect.void,
  settled: () => Effect.void,
  event: () => Effect.void,
}

export type Hosts = Record<string, Host<any, any, any, any, any, any>>

export type OpsOf<H> = H extends Host<any, infer O, any, any, any, any> ? O : never
export type ErrorOf<H> = H extends Host<any, any, any, any, any, infer E> ? E : never
export type QueriesOf<H> = H extends Host<any, any, infer Q, any, any, any> ? Q : never
export type HelpersOf<H> = H extends Host<any, any, any, infer Hp, any, any> ? Hp : never

export type ArgsField<A> = [A] extends [undefined] ? { readonly args?: never } : { readonly args: A }

export type HostAction<HS extends Hosts> = {
  [K in keyof HS & string]: {
    [Op in keyof OpsOf<HS[K]> & string]: {
      readonly host: K
      readonly op: Op
    } & ArgsField<OpsOf<HS[K]>[Op]["args"]>
  }[keyof OpsOf<HS[K]> & string]
}[keyof HS & string]

type IsClientHost<H> =
  H extends { readonly lifecycle: true }
    ? true
    : H extends { readonly surface: "terminal" | "image" }
      ? true
      : false

export type ManualKeys<HS extends Hosts> = {
  [K in keyof HS & string]: HS[K] extends Host<any, any, any, any, "manual", any>
    ? IsClientHost<HS[K]> extends true
      ? K
      : never
    : never
}[keyof HS & string]

export type ClientKeys<HS extends Hosts> = {
  [K in keyof HS & string]: IsClientHost<HS[K]> extends true ? K : never
}[keyof HS & string]
export type LifecycleKeys<HS extends Hosts> = ClientKeys<HS>

export type EnvAction<HS extends Hosts> =
  | { readonly host: "env"; readonly op: "start"; readonly args: { readonly host: ManualKeys<HS> | "server" } }
  | { readonly host: "env"; readonly op: "stop"; readonly args: { readonly host: ClientKeys<HS> | "server" } }
  | { readonly host: "env"; readonly op: "restart"; readonly args: { readonly host: "server" } }
  | { readonly host: "env"; readonly op: "network"; readonly args: NetworkConditions }
  | { readonly host: "env"; readonly op: "cut"; readonly args?: never }
  | { readonly host: "env"; readonly op: "heal"; readonly args?: never }

export type EnvError =
  | HostError
  | OpenCodeDriverError
  | LlmController.LlmControllerError
  | SimulationCompatibilityError
  | ReplayStoreError

export type HostsError =
  | EnvError
  | OpenCodeUi.UiPredicateError
  | OpenCodeUi.UiWaitOptionsError
  | ReplayStoreError

export interface Act<HS extends Hosts> {
  <K extends keyof HS & string, Op extends keyof OpsOf<HS[K]> & string>(
    action: {
      readonly host: K
      readonly op: Op
    } & ArgsField<OpsOf<HS[K]>[Op]["args"]>,
  ): Effect.Effect<OpsOf<HS[K]>[Op]["reply"], ErrorOf<HS[K]> | HostError>
  (action: {
    readonly host: "env"
    readonly op: "start"
    readonly args: { readonly host: ManualKeys<HS> | "server" }
  }): Effect.Effect<void, EnvError>
  (action: {
    readonly host: "env"
    readonly op: "stop"
    readonly args: { readonly host: ClientKeys<HS> | "server" }
  }): Effect.Effect<void, EnvError>
  (action: { readonly host: "env"; readonly op: "restart"; readonly args: { readonly host: "server" } }): Effect.Effect<void, EnvError>
  (action: { readonly host: "env"; readonly op: "network"; readonly args: NetworkConditions }): Effect.Effect<void, EnvError>
  (action: { readonly host: "env"; readonly op: "cut"; readonly args?: never }): Effect.Effect<number, EnvError>
  (action: { readonly host: "env"; readonly op: "heal"; readonly args?: never }): Effect.Effect<void, EnvError>
}

export type NoReservedHostKeys<HS extends Hosts> =
  ("env" extends keyof HS ? { readonly env: never } : unknown) &
  ("server" extends keyof HS ? { readonly server: never } : unknown)

export interface HostNetwork {
  readonly connections: () => Effect.Effect<number, OpenCodeDriverError>
}

export type HostsContext<HS extends Hosts, Net extends boolean = false> = {
  readonly act: Act<HS>
  readonly hosts: { [K in keyof HS]: HelpersOf<HS[K]> & QueriesOf<HS[K]> }
  readonly opencode: OpenCodeSdk.OpenCode
  readonly environment: Readonly<Record<string, string>>
  readonly directory: string
  readonly artifacts: string
  readonly fs: ProjectFileSystem
} & (Net extends true ? { readonly network: HostNetwork } : {})

export type Context<HS extends Hosts, Net extends boolean = false> = HostsContext<HS, Net>

export type HostsSettleError =
  | OpenCodeDriverError
  | LlmController.LlmControllerError
  | LlmController.LlmSettlementError
  | OpenCodeUi.OperationError

export type HostsDriver<HS extends Hosts, Net extends boolean = false> = HostsContext<HS, Net> & {
  readonly settle: () => Effect.Effect<RunReport, HostsSettleError>
}
