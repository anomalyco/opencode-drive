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

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
const pngVideo =
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAACXBIWXMAAAABAAAAAQBPJcTWAAAAEUlEQVR4nGNkqGcAAhYGMAAABiwAhQHKmNgAAAAASUVORK5CYII="
const capturePng = process.env.FAKE_RUNE_VIDEO === "1" ? pngVideo : png
const captureSize = process.env.FAKE_RUNE_VIDEO === "1" ? 2 : 1
let screen = "Fake Rune"

const elements = [
  {
    id: "prompt",
    num: 1,
    x: 0,
    y: 0,
    width: 1280,
    height: 40,
    focusable: true,
    focused: true,
    clickable: true,
    editor: true,
  },
]

const state = () => ({
  focused: { renderable: 1, editor: true },
  elements,
})

const snapshot = () => ({
  format: "opencode-ui-snapshot-v1",
  nodes: [
    {
      id: "prompt",
      role: "textbox",
      label: "Prompt",
      element: 1,
      focused: true,
      disabled: false,
    },
    {
      id: "model-provider",
      role: "text",
      label: "Simulation",
      element: 2,
    },
    {
      id: "model-name",
      role: "text",
      label: "Simulated Model",
      element: 3,
    },
  ],
})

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
          readonly text?: string
          readonly key?: string
          readonly direction?: string
          readonly target?: number
          readonly action?: string
          readonly cols?: number
          readonly rows?: number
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
      const result = respond(request.method, request.params)
      if (request.id !== undefined)
        socket.send(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }))
    },
  },
})

function respond(
  method: string,
  params?: {
    readonly requiredCapabilities?: ReadonlyArray<string>
    readonly optionalCapabilities?: ReadonlyArray<string>
    readonly text?: string
    readonly key?: string
    readonly direction?: string
    readonly target?: number
    readonly action?: string
    readonly cols?: number
    readonly rows?: number
  },
) {
  switch (method) {
    case "simulation.handshake":
      return {
        protocolVersion: 1,
        role: "ui",
        server: { name: "fake-rune", version: "test" },
        surface: "image",
        capabilities: [
          ...new Set([
            ...(params?.requiredCapabilities ?? []),
            ...(params?.optionalCapabilities ?? []),
          ]),
        ].filter((capability) =>
          !(process.env.FAKE_RUNE_NO_SNAPSHOT === "1" && capability === "ui.snapshot"),
        ),
      }
    case "ui.snapshot":
      return snapshot()
    case "ui.captureImage":
      return {
        format: "png",
        width: captureSize,
        height: captureSize,
        scale: 1,
        data: capturePng,
      }
    case "ui.matches":
      return screen.includes(params?.text ?? "")
    case "ui.type":
      screen += `\n${params?.text ?? ""}`
      return state()
    case "ui.enter":
      screen += "\n[enter]"
      return state()
    case "ui.press":
      screen += `\n[press ${params?.key ?? ""}]`
      return state()
    case "ui.arrow":
      screen += `\n[arrow ${params?.direction ?? ""}]`
      return state()
    case "ui.focus":
      screen += `\n[focus ${params?.target ?? ""}]`
      return state()
    case "ui.click":
      screen += `\n[click ${params?.target ?? ""}]`
      return state()
    case "ui.mouse":
      screen += `\n[mouse ${params?.action ?? ""}]`
      return state()
    case "ui.resize":
      screen += `\n[resize ${params?.cols ?? 0}x${params?.rows ?? 0}]`
      return state()
    default:
      return state()
  }
}

const lifetime = Number(process.env.FAKE_RUNE_LIFETIME_MS)
let timer: ReturnType<typeof setTimeout> | undefined
if (Number.isFinite(lifetime)) timer = setTimeout(() => process.exit(0), lifetime)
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
if (timer !== undefined) clearTimeout(timer)
await ui.stop(true)
