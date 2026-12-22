import { once } from "node:events"
import { createConnection, createServer, type Socket } from "node:net"
import { afterEach, describe, expect, it } from "vitest"
import { makeChaosProxy, type ChaosProxy } from "../../src/instance/proxy.js"

const cleanups: Array<() => void> = []

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

function makeUpstream() {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    fetch(request) {
      const url = new URL(request.url)
      if (url.pathname === "/echo") return new Response("pong")
      if (url.pathname === "/stream") {
        const stream = new ReadableStream<Uint8Array>({
          async start(controller) {
            const encoder = new TextEncoder()
            for (let index = 0; index < 5; index++) {
              controller.enqueue(encoder.encode(`chunk-${index}\n`))
              await Bun.sleep(30)
            }
            controller.close()
          },
        })
        return new Response(stream, {
          headers: { "content-type": "text/plain" },
        })
      }
      return new Response("not found", { status: 404 })
    },
  })
  cleanups.push(() => server.stop(true))
  return server
}

function makeProxy(upstream: { port: number }): ChaosProxy {
  const proxy = makeChaosProxy({
    resolveTarget: () =>
      Promise.resolve({ hostname: "127.0.0.1", port: upstream.port }),
  })
  cleanups.push(() => proxy.close())
  return proxy
}

describe("chaos proxy", () => {
  it("forwards requests unimpaired by default", async () => {
    const proxy = makeProxy(makeUpstream())
    const response = await fetch(`${proxy.url}/echo`)
    expect(response.status).toBe(200)
    expect(await response.text()).toBe("pong")
  })

  it("adds latency while preserving chunk order", async () => {
    const proxy = makeProxy(makeUpstream())
    proxy.set({ latencyMs: 100 })
    const started = Date.now()
    const response = await fetch(`${proxy.url}/echo`)
    const body = await response.text()
    const elapsed = Date.now() - started
    expect(body).toBe("pong")
    // Request and response each cross the proxy once.
    expect(elapsed).toBeGreaterThanOrEqual(190)

    proxy.set({ latencyMs: 20, jitterMs: 50 })
    const streamed = await fetch(`${proxy.url}/stream`)
    expect(await streamed.text()).toBe(
      "chunk-0\nchunk-1\nchunk-2\nchunk-3\nchunk-4\n",
    )
  })

  it.each(["upstream", "downstream"])("preserves bytes under %s backpressure", async (direction) => {
    const upstream = createServer()
    const incoming = once(upstream, "connection") as Promise<[Socket]>
    upstream.listen(0, "127.0.0.1")
    cleanups.push(() => upstream.close())
    await once(upstream, "listening")
    const address = upstream.address()
    if (!address || typeof address === "string") throw new Error("No TCP address")

    const proxy = makeProxy(address)
    proxy.set({ blackhole: true })
    const client = createConnection({ host: "127.0.0.1", port: proxy.port })
    cleanups.push(() => client.destroy())
    await once(client, "connect")
    const [peer] = await incoming
    cleanups.push(() => peer.destroy())

    const [sender, receiver] = direction === "upstream" ? [client, peer] : [peer, client]
    receiver.pause()
    // Queue enough data to exceed the peer's send buffer while its reads are paused.
    const payload = Buffer.alloc(16 * 1024 * 1024)
    for (let index = 0; index < payload.length; index++) payload[index] = index % 251
    const chunks: Buffer[] = []
    let total = 0
    const received = new Promise<Buffer>((resolve, reject) => {
      receiver.on("data", (chunk: Buffer) => {
        chunks.push(chunk)
        total += chunk.length
        if (total >= payload.length) resolve(Buffer.concat(chunks))
      })
      receiver.once("error", reject)
    })

    await new Promise<void>((resolve, reject) => {
      sender.write(payload, (error) => (error ? reject(error) : resolve()))
    })
    proxy.set({})
    receiver.resume()
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const actual = await Promise.race([
        received,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`Received ${total} of ${payload.length} bytes`)), 10_000)
        }),
      ])
      expect(actual.equals(payload)).toBe(true)
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  })

  it("kills established connections mid-stream", async () => {
    const proxy = makeProxy(makeUpstream())
    const response = await fetch(`${proxy.url}/stream`)
    const reader = response.body!.getReader()
    const first = await reader.read()
    expect(first.done).toBe(false)
    expect(proxy.connections()).toBeGreaterThan(0)
    expect(proxy.killConnections()).toBeGreaterThan(0)
    await expect(async () => {
      for (;;) {
        const next = await reader.read()
        if (next.done) return
      }
    }).rejects.toThrow()
    expect(proxy.connections()).toBe(0)
  })

  it("refuses new connections while keeping established ones", async () => {
    const proxy = makeProxy(makeUpstream())
    const response = await fetch(`${proxy.url}/stream`)
    const reader = response.body!.getReader()
    expect((await reader.read()).done).toBe(false)

    proxy.set({ refuseNew: true })
    await expect(fetch(`${proxy.url}/echo`)).rejects.toThrow()

    // The established stream still completes.
    let body = ""
    const decoder = new TextDecoder()
    for (;;) {
      const next = await reader.read()
      if (next.done) break
      body += decoder.decode(next.value)
    }
    expect(body).toContain("chunk-4")

    proxy.set({})
    const recovered = await fetch(`${proxy.url}/echo`)
    expect(await recovered.text()).toBe("pong")
  })

  it("stalls traffic in a blackhole and flushes when cleared", async () => {
    const proxy = makeProxy(makeUpstream())
    proxy.set({ blackhole: true })
    const pending = fetch(`${proxy.url}/echo`)
    const timeout = Symbol("timeout")
    const stalled = await Promise.race([pending, Bun.sleep(200).then(() => timeout)])
    expect(stalled).toBe(timeout)

    proxy.set({})
    const response = await pending
    expect(await response.text()).toBe("pong")
  })

  it("terminates connections when the upstream is gone", async () => {
    const upstream = makeUpstream()
    const proxy = makeProxy(upstream)
    upstream.stop(true)
    await expect(fetch(`${proxy.url}/echo`)).rejects.toThrow()
  })
})
