import { existsSync } from "node:fs"
import { mkdir, readdir, rm } from "node:fs/promises"
import { join } from "node:path"

const root = join(import.meta.dir, "..")
const work = join(root, ".tmp", "pack-verify")
const destination = join(work, "tarballs")
const consumer = join(work, "consumer")
const installed = join(consumer, "node_modules", "opencode-drive")

const run = (command: string[], cwd: string) => {
  const result = Bun.spawnSync(command, { cwd, stdout: "pipe", stderr: "pipe" })
  if (result.exitCode !== 0) {
    process.stderr.write(result.stdout)
    process.stderr.write(result.stderr)
    throw new Error(`command failed: ${command.join(" ")}`)
  }
  return result.stdout.toString()
}

await rm(work, { recursive: true, force: true })
await mkdir(destination, { recursive: true })
await mkdir(installed, { recursive: true })
try {
  run(["bun", "pm", "pack", "--destination", destination], root)
  const tarball = (await readdir(destination)).find((name) => name.endsWith(".tgz"))
  if (!tarball) throw new Error("bun pm pack produced no tarball")
  run(["tar", "-xzf", join(destination, tarball), "--strip-components=1", "-C", installed], consumer)

  const imports = [
    "opencode-drive",
    "opencode-drive/client",
    "opencode-drive/driver",
    "opencode-drive/frame",
    "opencode-drive/llm",
    "opencode-drive/recording",
    "opencode-drive/replay",
  ]
  run(
    [
      "bun",
      "-e",
      `for (const name of ${JSON.stringify(imports)}) { const mod = await import(name); if (!mod || Object.keys(mod).length === 0) throw new Error(name + " exported nothing") }
const root = await import("opencode-drive")
if (root.Errors.HostError !== root.HostError) throw new Error("Errors.HostError mismatch")
if (!root.Errors.ReplayStoreError) throw new Error("Errors.ReplayStoreError missing")`,
    ],
    consumer,
  )
  if (!existsSync(join(installed, "src", "errors.ts"))) throw new Error("packed tarball omits src/errors.ts")
  console.log("packed tarball imports verified")
} finally {
  await rm(work, { recursive: true, force: true })
}
