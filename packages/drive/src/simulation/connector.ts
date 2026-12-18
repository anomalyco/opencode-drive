import * as Context from "effect/Context"
import * as Cause from "effect/Cause"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Queue from "effect/Queue"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import { RpcClient, RpcClientError } from "effect/rpc"
import packageJson from "../../package.json" with { type: "json" }
import * as OpenCodeRpcProtocol from "./opencode-protocol.js"
import {
  Backend as BackendProtocol,
  Frontend as FrontendProtocol,
  Handshake,
} from "./protocol.js"
import { Image } from "./protocol/image.js"
import { Terminal } from "./protocol/terminal.js"
import { BackendRpcs, ImageRpcs, SimulationRequestError, TerminalRpcs, UiRpcs } from "./rpc.js"

export class SimulationConnectionError extends Schema.TaggedError<SimulationConnectionError>()(
  "SimulationConnectionError",
  {
    endpoint: Schema.String,
    operation: Schema.String,
    message: Schema.String,
  },
) {}

export class SimulationCompatibilityError extends Schema.TaggedError<SimulationCompatibilityError>()(
  "SimulationCompatibilityError",
  {
    endpoint: Schema.String,
    role: Handshake.EndpointRole,
    message: Schema.String,
  },
) {}

export class SimulationEventStreamError extends Schema.TaggedError<SimulationEventStreamError>()(
  "SimulationEventStreamError",
  {
    endpoint: Schema.String,
    message: Schema.String,
  },
) {}

export const EndpointCompatibility = Schema.TaggedUnion({
  Negotiated: {
    endpoint: Schema.String,
    role: Handshake.EndpointRole,
    protocolVersion: Handshake.ProtocolVersion,
    server: Handshake.Identity,
    capabilities: Schema.Array(Handshake.Capability),
  },
  Legacy: {
    endpoint: Schema.String,
    role: Handshake.EndpointRole,
    profile: Schema.Literal("opencode-simulation-jsonrpc-v0"),
    reason: Schema.String,
  },
})
export type EndpointCompatibility = typeof EndpointCompatibility.Type

export function supportsCapability(
  compatibility: EndpointCompatibility,
  capability: Handshake.Capability,
) {
  return compatibility._tag === "Negotiated" &&
    compatibility.capabilities.includes(capability)
}

/** The frontend surfaces Drive drives, each with its schema module in `./protocol/`. */
export type Surface = typeof Terminal.Surface | typeof Image.Surface

/** What Drive needs from each surface beyond the core protocol. */
const surfaceRequired: Record<Surface, ReadonlyArray<Handshake.Capability>> = {
  [Terminal.Surface]: ["ui.capture", "ui.recording.finish"],
  // Image native recording is optional so older Rune builds without
  // ui.recording.finish still connect (gui() falls back to screenshots).
  [Image.Surface]: ["ui.captureImage"],
}

function isSurface(surface: Handshake.Surface): surface is Surface {
  return Object.hasOwn(surfaceRequired, surface)
}

/**
 * The surface a capability belongs to, or undefined for a core capability.
 * Shared surface capabilities (such as ui.recording.finish) report terminal
 * for compatibility; use supportsUiCapability with the connection's surface.
 */
export function capabilitySurface(capability: Handshake.Capability): Surface | undefined {
  if ((Terminal.Capabilities as ReadonlyArray<string>).includes(capability)) return Terminal.Surface
  if ((Image.Capabilities as ReadonlyArray<string>).includes(capability)) return Image.Surface
  return undefined
}

function surfaceDeclares(
  surface: Handshake.Surface,
  capability: Handshake.Capability,
): boolean {
  if (surface === Terminal.Surface)
    return (Terminal.Capabilities as ReadonlyArray<string>).includes(capability)
  if (surface === Image.Surface)
    return (Image.Capabilities as ReadonlyArray<string>).includes(capability)
  return false
}

/**
 * Whether a UI endpoint offers a capability. A surface's capability counts only when the endpoint
 * declares that surface (capabilities shared by surfaces, such as ui.recording.finish, count for
 * either surface that declares them).
 */
export function supportsUiCapability(
  connection: Pick<UiConnection, "compatibility" | "surface">,
  capability: Handshake.Capability,
) {
  const isSurfaceCap =
    surfaceDeclares(Terminal.Surface, capability) ||
    surfaceDeclares(Image.Surface, capability)
  if (isSurfaceCap && !surfaceDeclares(connection.surface, capability)) return false
  if (connection.compatibility._tag === "Legacy")
    return connection.surface === Terminal.Surface &&
      (!isSurfaceCap || surfaceDeclares(Terminal.Surface, capability))
  return supportsCapability(connection.compatibility, capability)
}

export type CompatibilityPolicy = "required" | "preferred"

export interface Options {
  readonly connectTimeout?: number
  readonly requestTimeout?: number
  readonly attach?: boolean
  readonly compatibility?: CompatibilityPolicy
  /** For a UI endpoint: the surface the caller drives. A different declared surface fails the handshake. */
  readonly surface?: Surface
  /** Extra optional capabilities offered in the UI handshake (for example surface recordings). */
  readonly optionalCapabilities?: ReadonlyArray<Handshake.Capability>
}

/** The core frontend RPCs and every surface's: `OpenCodeUi` exposes the declared surface's only. */
const ClientUiRpcs = UiRpcs.merge(TerminalRpcs, ImageRpcs)

export type UiClient = RpcClient.FromGroup<
  typeof ClientUiRpcs,
  RpcClientError.RpcClientError
>
export type BackendClient = RpcClient.FromGroup<
  typeof BackendRpcs,
  RpcClientError.RpcClientError
>

export interface UiConnection {
  readonly endpoint: string
  readonly rpc: UiClient
  readonly compatibility: EndpointCompatibility
  /** The surface the endpoint declares; a terminal when it declares none (or predates the handshake). */
  readonly surface: Handshake.Surface
}

export type ToolEvent =
  | { readonly type: "invocation"; readonly invocation: BackendProtocol.ToolInvocation }
  | { readonly type: "cancellation"; readonly cancellation: BackendProtocol.ToolCancellation }
  | { readonly type: "barrier"; readonly completed: Deferred.Deferred<void> }

export interface BackendConnection {
  readonly endpoint: string
  readonly rpc: BackendClient
  readonly compatibility: EndpointCompatibility
  readonly requests: Stream.Stream<
    BackendProtocol.OpenedExchange,
    Schema.SchemaError
  >
  readonly toolEvents: Stream.Stream<ToolEvent, Schema.SchemaError>
  readonly flushToolEvents: () => Effect.Effect<void, SimulationEventStreamError>
  readonly closed: Effect.Effect<void>
  readonly attach: () => Effect.Effect<
    { readonly attached: true },
    | SimulationConnectionError
    | RpcClientError.RpcClientError
    | SimulationRequestError
  >
  readonly attachTools: (
    tools: ReadonlyArray<BackendProtocol.ToolRegistration>,
  ) => Effect.Effect<
    { readonly attached: true },
    | SimulationCompatibilityError
    | SimulationConnectionError
    | RpcClientError.RpcClientError
    | SimulationRequestError
  >
  readonly updateTool: (
    params: BackendProtocol.ToolUpdateParams,
  ) => Effect.Effect<
    { readonly ok: true },
    | SimulationConnectionError
    | RpcClientError.RpcClientError
    | SimulationRequestError
  >
  readonly finishTool: (
    params: BackendProtocol.ToolFinishParams,
  ) => Effect.Effect<
    { readonly ok: true },
    | SimulationConnectionError
    | RpcClientError.RpcClientError
    | SimulationRequestError
  >
  readonly failTool: (
    params: BackendProtocol.ToolFailParams,
  ) => Effect.Effect<
    { readonly ok: true },
    | SimulationConnectionError
    | RpcClientError.RpcClientError
    | SimulationRequestError
  >
}

const toolCapabilities = [
  "tool.attach",
  "tool.update",
  "tool.finish",
  "tool.fail",
  "tool.invocation",
  "tool.cancel",
] as const satisfies ReadonlyArray<Handshake.Capability>
const toolCapabilitySet: ReadonlySet<Handshake.Capability> = new Set(toolCapabilities)

export const ui = Effect.fn("SimulationConnector.ui")(function* (
  endpoint: string,
  options?: Options,
) {
  let declared: Handshake.Surface = Handshake.DefaultSurface
  let explicit = false
  const protocol = yield* OpenCodeRpcProtocol.make(endpoint, {
    connectTimeout: options?.connectTimeout,
    firstWireId: 0,
    surface: () => declared,
  })
  const rpc = yield* RpcClient.make(ClientUiRpcs).pipe(
    Effect.provideService(RpcClient.Protocol, protocol),
  )
  // Only core capabilities are required on the wire. Every surface's are optional: which ones Drive
  // needs depends on the surface the endpoint declares, so an endpoint of another surface answers
  // the handshake and fails below with the surface it declares rather than missing capabilities.
  const optionalCore: ReadonlyArray<Handshake.Capability> = ["ui.snapshot", "ui.click.semantic", "ui.mouse"]
  const required = FrontendProtocol.Capabilities.filter((capability) => !optionalCore.includes(capability))
  const optional = [...new Set<Handshake.Capability>([
    ...optionalCore,
    ...Terminal.Capabilities,
    ...Image.Capabilities,
    ...(options?.optionalCapabilities ?? []),
  ])]
  const compatibility = yield* negotiate(
    endpoint,
    "ui",
    required,
    rpc["simulation.handshake"]({
      client: { name: "opencode-drive", version: packageJson.version },
      expectedRole: "ui",
      offeredVersions: [1],
      requiredCapabilities: required,
      optionalCapabilities: optional,
    }).pipe(Effect.tap((response) => Effect.sync(() => {
      declared = Handshake.surfaceOf(response)
      explicit = response.surface !== undefined
    }))),
    options?.compatibility,
  )
  const fail = (message: string) =>
    Effect.fail(new SimulationCompatibilityError({ endpoint, role: "ui", message }))
  if (options?.surface !== undefined && declared !== options.surface)
    return yield* fail(
      `Expected the ${options.surface} UI surface, but the endpoint declares the ${declared} surface`,
    )
  // The surface the caller drives, else the one the endpoint declares; an endpoint from before
  // surfaces (`opencode-drive send`) is checked command by command instead.
  const needed = options?.surface !== undefined
    ? surfaceRequired[options.surface]
    : explicit && isSurface(declared)
      ? surfaceRequired[declared]
      : []
  const missing = compatibility._tag === "Negotiated"
    ? needed.filter((capability) => !compatibility.capabilities.includes(capability))
    : []
  if (missing.length > 0)
    return yield* fail(
      `Simulation endpoint with the ${declared} surface is missing required capabilities: ${missing.join(", ")}`,
    )
  return { endpoint, rpc, compatibility, surface: declared } satisfies UiConnection
})

export const backend = Effect.fn("SimulationConnector.backend")(function* (
  endpoint: string,
  options?: Options,
) {
  const requests = yield* Queue.unbounded<
    BackendProtocol.OpenedExchange,
    Schema.SchemaError
  >()
  const toolEvents = yield* Queue.unbounded<ToolEvent, Schema.SchemaError>()
  const closed = yield* Deferred.make<void>()
  const close = Effect.all([
    Deferred.succeed(closed, undefined),
    Queue.shutdown(requests),
    Queue.shutdown(toolEvents),
  ], { discard: true })
  yield* Effect.addFinalizer(() => close)
  const protocol = yield* OpenCodeRpcProtocol.make(endpoint, {
    connectTimeout: options?.connectTimeout,
    firstWireId: 0,
    onClose: () => close,
    onNotification: ({ method, params }) => {
      switch (method) {
        case "llm.request":
          return Effect.matchEffect(
            Schema.decodeUnknownEffect(BackendProtocol.OpenedExchange)(params),
            {
              onFailure: (error) => Queue.fail(requests, error).pipe(Effect.asVoid),
              onSuccess: (request) => Queue.offer(requests, request).pipe(Effect.asVoid),
            },
          )
        case "tool.invocation":
          return Effect.matchEffect(
            Schema.decodeUnknownEffect(BackendProtocol.ToolInvocation)(params),
            {
              onFailure: (error) => Queue.fail(toolEvents, error).pipe(Effect.asVoid),
              onSuccess: (invocation) =>
                Queue.offer(toolEvents, { type: "invocation", invocation }).pipe(Effect.asVoid),
            },
          )
        case "tool.cancel":
          return Effect.matchEffect(
            Schema.decodeUnknownEffect(BackendProtocol.ToolCancellation)(params),
            {
              onFailure: (error) => Queue.fail(toolEvents, error).pipe(Effect.asVoid),
              onSuccess: (cancellation) =>
                Queue.offer(toolEvents, { type: "cancellation", cancellation }).pipe(Effect.asVoid),
            },
          )
        default:
          return Effect.void
      }
    },
  })
  const rpc = yield* RpcClient.make(BackendRpcs).pipe(
    Effect.provideService(RpcClient.Protocol, protocol),
  )
  const required = BackendProtocol.Capabilities.filter(
    (capability) =>
      capability !== "llm.pending" &&
      capability !== "llm.tool-input-delta" &&
      !toolCapabilitySet.has(capability),
  )
  const compatibility = yield* negotiate(
    endpoint,
    "backend",
    required,
    rpc["simulation.handshake"]({
      client: { name: "opencode-drive", version: packageJson.version },
      expectedRole: "backend",
      offeredVersions: [1],
      requiredCapabilities: required,
      optionalCapabilities: ["llm.pending", "llm.tool-input-delta", ...toolCapabilities],
    }),
    options?.compatibility,
  )
  const attach = Effect.fn("SimulationConnector.attach")(() =>
    rpc["llm.attach"]().pipe(
      Effect.timeoutOrElse({
        duration: options?.requestTimeout ?? 30_000,
        orElse: () =>
          Effect.fail(
            new SimulationConnectionError({
              endpoint,
              operation: "llm.attach",
              message: `llm.attach timed out after ${options?.requestTimeout ?? 30_000}ms`,
            }),
          ),
      }),
    ),
  )
  if (options?.attach !== false) yield* attach()
  const withTimeout = <A, E>(operation: string, effect: Effect.Effect<A, E>) =>
    effect.pipe(
      Effect.timeoutOrElse({
        duration: options?.requestTimeout ?? 30_000,
        orElse: () =>
          Effect.fail(
            new SimulationConnectionError({
              endpoint,
              operation,
              message: `${operation} timed out after ${options?.requestTimeout ?? 30_000}ms`,
            }),
          ),
      }),
    )
  const attachTools: BackendConnection["attachTools"] = (tools) => {
    const missing = toolCapabilities.filter(
      (capability) => !supportsCapability(compatibility, capability),
    )
    if (missing.length > 0)
      return Effect.fail(
        new SimulationCompatibilityError({
          endpoint,
          role: "backend",
          message: `Simulation endpoint is missing required capabilities: ${missing.join(", ")}`,
        }),
      )
    return withTimeout("tool.attach", rpc["tool.attach"]({ tools }))
  }
  const updateTool: BackendConnection["updateTool"] = (params) =>
    withTimeout("tool.update", rpc["tool.update"](params))
  const finishTool: BackendConnection["finishTool"] = (params) =>
    withTimeout("tool.finish", rpc["tool.finish"](params))
  const failTool: BackendConnection["failTool"] = (params) =>
    withTimeout("tool.fail", rpc["tool.fail"](params))
  const flushToolEvents = Effect.fn("SimulationConnector.flushToolEvents")(function* () {
    const completed = yield* Deferred.make<void>()
    const offered = yield* Queue.offer(toolEvents, { type: "barrier", completed })
    if (!offered)
      return yield* Effect.fail(
        new SimulationEventStreamError({
          endpoint,
          message: "Dynamic tool event stream is unavailable",
        }),
      )
    yield* Deferred.await(completed)
    return undefined
  })
  return {
    endpoint,
    rpc,
    compatibility,
    requests: Stream.fromQueue(requests),
    toolEvents: Stream.fromQueue(toolEvents),
    flushToolEvents,
    closed: Deferred.await(closed),
    attach,
    attachTools,
    updateTool,
    finishTool,
    failTool,
  } satisfies BackendConnection
})

export interface Interface {
  readonly ui: typeof ui
  readonly backend: typeof backend
}

export class Service extends Context.Service<Service, Interface>()(
  "opencode-drive/SimulationConnector",
) {}

export const layer = Layer.succeed(Service, Service.of({ ui, backend }))

const negotiate = Effect.fn("SimulationConnector.negotiate")(function* (
  endpoint: string,
  role: Handshake.EndpointRole,
  required: ReadonlyArray<Handshake.Capability>,
  handshake: Effect.Effect<Handshake.Response, unknown>,
  policy: CompatibilityPolicy = "preferred",
) {
  const legacy = (reason: string): EndpointCompatibility =>
    EndpointCompatibility.cases.Legacy.make({
      endpoint,
      role,
      profile: "opencode-simulation-jsonrpc-v0",
      reason,
    })
  const result = yield* Effect.exit(handshake)
  if (result._tag === "Success") {
    const missing = required.filter(
      (capability) => !result.value.capabilities.includes(capability),
    )
    if (result.value.role !== role || missing.length > 0)
      return yield* Effect.fail(
        new SimulationCompatibilityError({
          endpoint,
          role,
          message: result.value.role !== role
            ? `Expected ${role} simulation endpoint, received ${result.value.role}`
            : `Simulation endpoint is missing required capabilities: ${missing.join(", ")}`,
        }),
      )
    return EndpointCompatibility.cases.Negotiated.make({
      endpoint,
      role: result.value.role,
      protocolVersion: result.value.protocolVersion,
      server: result.value.server,
      capabilities: result.value.capabilities,
    })
  }
  const cause = result.cause
  const message = Cause.pretty(cause)
  if (policy === "preferred" && isHandshakeUnavailable(cause))
    return legacy(message)
  return yield* Effect.fail(
    new SimulationCompatibilityError({ endpoint, role, message }),
  )
})

function isHandshakeUnavailable(cause: Cause.Cause<unknown>) {
  const failure = Cause.findErrorOption(cause)
  return Option.isSome(failure) &&
    failure.value instanceof SimulationRequestError &&
    failure.value.code === -32601
}

export * as SimulationConnector from "./connector.js"
