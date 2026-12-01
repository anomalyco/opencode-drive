export interface WireRequest {
  readonly jsonrpc: "2.0"
  readonly id: number
  readonly method: string
  readonly params?: unknown
}

export interface ReceivedRequest {
  readonly raw: string
  readonly request: WireRequest
  readonly socket: Bun.ServerWebSocket<undefined>
}

const terminalCapabilities = new Set(["ui.capture", "ui.recording.finish", "ui.recording.pointer"])

export function startTransportPeer(
  onRequest: (received: ReceivedRequest) => void,
  options?: {
    readonly handshake?: boolean
    /** The surface the handshake declares; none (a terminal, as endpoints from before surfaces) by default. */
    readonly surface?: string
    readonly capabilities?: (
      offered: ReadonlyArray<string>,
    ) => ReadonlyArray<string>
  },
) {
  const received: ReceivedRequest[] = []
  const server = Bun.serve<undefined>({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, server) {
      if (server.upgrade(request, { data: undefined })) return
      return new Response("simulation transport test peer", { status: 426 })
    },
    websocket: {
      message(socket, message) {
        const raw = String(message)
        const value = { raw, request: JSON.parse(raw) as WireRequest, socket }
        if (
          value.request.method === "simulation.handshake" &&
          options?.handshake !== false
        ) {
          const params = value.request.params as {
            readonly expectedRole: "ui" | "backend"
            readonly requiredCapabilities: ReadonlyArray<string>
            readonly optionalCapabilities: ReadonlyArray<string>
          }
          // By default it offers what was asked for, less the other surface's capabilities.
          const capabilities = options?.capabilities?.([
            ...params.requiredCapabilities,
            ...params.optionalCapabilities,
          ]) ?? [
            ...params.requiredCapabilities,
            ...params.optionalCapabilities,
          ].filter((capability) =>
            options?.surface === "image"
              ? !terminalCapabilities.has(capability)
              : capability !== "ui.captureImage",
          )
          // As OpenCode's endpoints do, a handshake requiring what the peer lacks fails.
          const missing = params.requiredCapabilities.filter((capability) => !capabilities.includes(capability))
          if (missing.length > 0) {
            sendError(socket, value.request, `Simulation endpoint is missing required capabilities: ${missing.join(", ")}`)
            return
          }
          sendResult(socket, value.request, {
            protocolVersion: 1,
            role: params.expectedRole,
            server: { name: "opencode", version: "test" },
            capabilities,
            ...(options?.surface === undefined ? {} : { surface: options.surface }),
          })
          return
        }
        received.push(value)
        onRequest(value)
      },
    },
  })

  return {
    url: `ws://127.0.0.1:${server.port}`,
    received,
    stop: () => server.stop(true),
  }
}

export function sendResult(
  socket: Bun.ServerWebSocket<undefined>,
  request: WireRequest,
  result: unknown,
) {
  socket.send(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }))
}

export function sendError(
  socket: Bun.ServerWebSocket<undefined>,
  request: WireRequest,
  message: string,
  code = -32000,
) {
  socket.send(
    JSON.stringify({
      jsonrpc: "2.0",
      id: request.id,
      error: { code, message },
    }),
  )
}
