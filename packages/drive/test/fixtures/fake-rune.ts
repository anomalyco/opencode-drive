import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { mkdir } from "node:fs/promises"
import { dirname, join } from "node:path"

const manifest = (await Bun.file(
  `${process.env.DRIVE_REGISTRY_DIR}/${process.env.OPENCODE_DRIVE}.json`,
).json()) as {
  readonly endpoints: { readonly ui: string }
  readonly recording?: { readonly video: string; readonly fps: number }
}
const launchPath = process.env.RUNE_DIRS_ROOT === undefined
  ? undefined
  : join(process.env.RUNE_DIRS_ROOT, "launch.json")
const launchInfo: Record<string, unknown> = {
  pid: process.pid,
  argv: process.argv.slice(2),
  registry: process.env.DRIVE_REGISTRY_DIR,
  opencodeDrive: process.env.OPENCODE_DRIVE,
  runeDirsRoot: process.env.RUNE_DIRS_ROOT,
  endpoint: manifest.endpoints.ui,
  mark: process.env.FAKE_RUNE_MARK,
  recording: manifest.recording,
}
const writeLaunch = () => {
  if (launchPath === undefined) return
  mkdirSync(dirname(launchPath), { recursive: true })
  writeFileSync(launchPath, JSON.stringify(launchInfo))
}
writeLaunch()

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
const pngVideo =
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAACXBIWXMAAAABAAAAAQBPJcTWAAAAEUlEQVR4nGNkqGcAAhYGMAAABiwAhQHKmNgAAAAASUVORK5CYII="
const capturePng = process.env.FAKE_RUNE_VIDEO === "1" ? pngVideo : png
const captureSize = process.env.FAKE_RUNE_VIDEO === "1" ? 2 : 1
// A valid tiny H.264/yuv420p MP4 stands in for Rune's native encoding.
const fakeMp4 = "AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDEAAAAIZnJlZQAAAuptZGF0AAACrgYF//+q3EXpvebZSLeWLNgg2SPu73gyNjQgLSBjb3JlIDE2NSByMzIyMiBiMzU2MDVhIC0gSC4yNjQvTVBFRy00IEFWQyBjb2RlYyAtIENvcHlsZWZ0IDIwMDMtMjAyNSAtIGh0dHA6Ly93d3cudmlkZW9sYW4ub3JnL3gyNjQuaHRtbCAtIG9wdGlvbnM6IGNhYmFjPTEgcmVmPTMgZGVibG9jaz0xOjA6MCBhbmFseXNlPTB4MzoweDExMyBtZT1oZXggc3VibWU9NyBwc3k9MSBwc3lfcmQ9MS4wMDowLjAwIG1peGVkX3JlZj0xIG1lX3JhbmdlPTE2IGNocm9tYV9tZT0xIHRyZWxsaXM9MSA4eDhkY3Q9MSBjcW09MCBkZWFkem9uZT0yMSwxMSBmYXN0X3Bza2lwPTEgY2hyb21hX3FwX29mZnNldD0tMiB0aHJlYWRzPTEgbG9va2FoZWFkX3RocmVhZHM9MSBzbGljZWRfdGhyZWFkcz0wIG5yPTAgZGVjaW1hdGU9MSBpbnRlcmxhY2VkPTAgYmx1cmF5X2NvbXBhdD0wIGNvbnN0cmFpbmVkX2ludHJhPTAgYmZyYW1lcz0zIGJfcHlyYW1pZD0yIGJfYWRhcHQ9MSBiX2JpYXM9MCBkaXJlY3Q9MSB3ZWlnaHRiPTEgb3Blbl9nb3A9MCB3ZWlnaHRwPTIga2V5aW50PTI1MCBrZXlpbnRfbWluPTI1IHNjZW5lY3V0PTQwIGludHJhX3JlZnJlc2g9MCByY19sb29rYWhlYWQ9NDAgcmM9Y3JmIG1idHJlZT0xIGNyZj0yMy4wIHFjb21wPTAuNjAgcXBtaW49MCBxcG1heD02OSBxcHN0ZXA9NCBpcF9yYXRpbz0xLjQwIGFxPTE6MS4wMACAAAAAFGWIhAAz//7fMvgU1oUOdEIzZHS/AAAACEGaImxCv/7AAAAACAGeQXkK/8SBAAADXm1vb3YAAABsbXZoZAAAAAAAAAAAAAAAAAAAA+gAAAB4AAEAAAEAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAIAAAKJdHJhawAAAFx0a2hkAAAAAwAAAAAAAAAAAAAAAQAAAAAAAAB4AAAAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAQAAAAAACAAAAAgAAAAAAJGVkdHMAAAAcZWxzdAAAAAAAAAABAAAAeAAABAAAAQAAAAACAW1kaWEAAAAgbWRoZAAAAAAAAAAAAAAAAAAAMgAAAAYAVcQAAAAAAC1oZGxyAAAAAAAAAAB2aWRlAAAAAAAAAAAAAAAAVmlkZW9IYW5kbGVyAAAAAaxtaW5mAAAAFHZtaGQAAAABAAAAAAAAAAAAAAAkZGluZgAAABxkcmVmAAAAAAAAAAEAAAAMdXJsIAAAAAEAAAFsc3RibAAAAMBzdHNkAAAAAAAAAAEAAACwYXZjMQAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAACAAIASAAAAEgAAAAAAAAAARRMYXZjNjMuMS4xMDEgbGlieDI2NAAAAAAAAAAAAAAAABj//wAAADZhdmNDAWQACv/hABlnZAAKrNlfiIjARAAAAwAEAAADAMg8SJZYAQAGaOvjyyLA/fj4AAAAABBwYXNwAAAAAQAAAAEAAAAUYnRydAAAAAAAAMAwAAAAAAAAABhzdHRzAAAAAAAAAAEAAAADAAACAAAAABRzdHNzAAAAAAAAAAEAAAABAAAAKGN0dHMAAAAAAAAAAwAAAAEAAAQAAAAAAQAABgAAAAABAAACAAAAABxzdHNjAAAAAAAAAAEAAAABAAAAAwAAAAEAAAAgc3RzegAAAAAAAAAAAAAAAwAAAsoAAAAMAAAADAAAABRzdGNvAAAAAAAAAAEAAAAwAAAAYXVkdGEAAABZbWV0YQAAAAAAAAAhaGRscgAAAAAAAAAAbWRpcmFwcGwAAAAAAAAAAAAAAAAsaWxzdAAAACSpdG9vAAAAHGRhdGEAAAABAAAAAExhdmY2My4xLjEwMQ=="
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
      if (request.method === "simulation.handshake") {
        launchInfo.handshake = {
          requiredCapabilities: request.params?.requiredCapabilities,
          optionalCapabilities: request.params?.optionalCapabilities,
        }
        writeLaunch()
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
          !(process.env.FAKE_RUNE_NO_SNAPSHOT === "1" && capability === "ui.snapshot") &&
          !(process.env.FAKE_RUNE_NO_RECORDING === "1" && capability === "ui.recording.finish"),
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
    case "ui.recording.finish": {
      const video = manifest.recording?.video
      if (video === undefined) throw new Error("fake-rune: ui.recording.finish without manifest recording")
      mkdirSync(dirname(video), { recursive: true })
      writeFileSync(video, Buffer.from(fakeMp4, "base64"))
      const durationRaw = process.env.FAKE_RUNE_RECORDING_DURATION_MS
      return durationRaw === undefined
        ? { path: video }
        : { path: video, durationMs: Number(durationRaw) }
    }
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
