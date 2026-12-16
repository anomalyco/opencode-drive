import { existsSync } from "node:fs"
import { mkdir } from "node:fs/promises"
import { join } from "node:path"

const manifest = (await Bun.file(
  `${process.env.DRIVE_REGISTRY_DIR}/${process.env.OPENCODE_DRIVE}.json`,
).json()) as { readonly endpoints: { readonly ui: string } }
if (process.env.RUNE_DIRS_ROOT) {
  await mkdir(process.env.RUNE_DIRS_ROOT, { recursive: true })
  await Bun.write(
    join(process.env.RUNE_DIRS_ROOT, "launch.json"),
    JSON.stringify({
      pid: process.pid,
      argv: process.argv.slice(2),
      registry: process.env.DRIVE_REGISTRY_DIR,
      opencodeDrive: process.env.OPENCODE_DRIVE,
      runeDirsRoot: process.env.RUNE_DIRS_ROOT,
      endpoint: manifest.endpoints.ui,
      mark: process.env.FAKE_RUNE_MARK,
    }),
  )
}

const ui = Bun.serve({
  hostname: "127.0.0.1",
  port: Number(new URL(manifest.endpoints.ui).port),
  fetch(request, server) {
    if (server.upgrade(request)) return
    return new Response("drive websocket", { status: 426 })
  },
  websocket: {
    message(socket, input) {
      const request = JSON.parse(String(input)) as {
        readonly id?: number
        readonly method: string
        readonly params?: {
          readonly requiredCapabilities?: ReadonlyArray<string>
          readonly optionalCapabilities?: ReadonlyArray<string>
        }
      }
      if (process.env.FAKE_RUNE_NO_NEGOTIATE === "1" && request.method === "simulation.handshake") {
        if (request.id !== undefined)
          socket.send(JSON.stringify({
            jsonrpc: "2.0",
            id: request.id,
            error: { code: -32601, message: "method not found" },
          }))
        return
      }
      const result = request.method === "simulation.handshake"
        ? {
            protocolVersion: 1,
            role: "ui",
            server: { name: "fake-rune", version: "test" },
            surface: "image",
            capabilities: [
              ...new Set([
                ...(request.params?.requiredCapabilities ?? []),
                ...(request.params?.optionalCapabilities ?? []),
              ]),
            ],
          }
        : request.method === "ui.snapshot"
          ? { format: "opencode-ui-snapshot-v1", nodes: [] }
          : { focused: { renderable: 1, editor: true }, elements: [] }
      if (request.id !== undefined)
        socket.send(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }))
    },
  },
})

const trigger = process.env.FAKE_RUNE_EXIT_TRIGGER
await new Promise<void>((resolve) => {
  let poll: ReturnType<typeof setInterval> | undefined
  const finish = () => {
    if (poll !== undefined) clearInterval(poll)
    resolve()
  }
  if (trigger !== undefined)
    poll = setInterval(() => {
      if (existsSync(trigger)) finish()
    }, 25)
  process.once("SIGTERM", finish)
  process.once("SIGINT", finish)
})
await ui.stop(true)
