import { mkdir, rm, symlink } from "node:fs/promises"
import { createRequire } from "node:module"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import type { RunnerOptions } from "../driver/runner-options.js"

const packageRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)))
const requireFromDrive = createRequire(join(packageRoot, "package.json"))
const effectRoot = dirname(requireFromDrive.resolve("effect/package.json"))
const compilerRoot = dirname(requireFromDrive.resolve("@typescript/native-preview/package.json"))
const bunTypesRoot = dirname(requireFromDrive.resolve("@types/bun/package.json"))
const requireFromBunTypes = createRequire(join(bunTypesRoot, "package.json"))
const bunRuntimeTypesRoot = dirname(requireFromBunTypes.resolve("bun-types/package.json"))

/**
 * Prepares an OpenCode Drive program (a default-exported, fully provided
 * Effect) for the runner, type-checking its contract before importing it.
 */
export async function prepareModule(
  artifacts: string,
  script: string,
  options: RunnerOptions = {},
) {
  const source = await resolveSource(script)
  const root = await prepareRuntimeRoot(artifacts)
  await typecheck(root, source)
  const program = await compileScript(root, source)
  const runner = join(root, "program-runner.ts")
  const runModule = pathToFileURL(join(packageRoot, "src", "cli", "script.ts")).href
  await Bun.write(
    runner,
    [
      'import * as Effect from "effect/Effect"',
      `import { runModuleFile } from ${JSON.stringify(runModule)}`,
      `await Effect.runPromise(runModuleFile(${JSON.stringify(program)}, ${JSON.stringify(options)}))`,
      "",
    ].join("\n"),
  )
  return runner
}

export async function checkScript(artifacts: string, script: string) {
  const source = await resolveSource(script)
  const root = await prepareRuntimeRoot(artifacts)
  await typecheck(root, source)
}

async function resolveSource(script: string) {
  const source = resolve(script)
  if (!(await Bun.file(source).exists())) throw new Error(`program not found: ${source}`)
  return source
}

async function compileScript(root: string, source: string) {
  const entry = join(root, "script-entry.ts")
  const output = join(root, "compiled")
  await Bun.write(entry, `export { default } from ${JSON.stringify(source)}\n`)
  const result = await Bun.build({
    entrypoints: [entry],
    outdir: output,
    target: "bun",
    packages: "bundle",
    external: ["opencode-drive", "opencode-drive/*", "effect", "effect/*"],
    sourcemap: "inline",
  })
  if (!result.success) {
    const diagnostics = result.logs.map((log) => log.message).join("\n")
    throw new Error(diagnostics || `failed to compile script: ${source}`)
  }
  const file = result.outputs.find((item) => item.kind === "entry-point")?.path
  if (!file) throw new Error(`script compilation produced no entry point: ${source}`)
  return file
}

async function typecheck(root: string, source: string) {
  const contractFile = join(root, "program-contract.ts")
  const tsconfig = join(root, "program-tsconfig.json")
  await Bun.write(
    contractFile,
    [
      'import type * as Effect from "effect/Effect"',
      `import program from ${JSON.stringify(source)}`,
      "const checked: Effect.Effect<unknown, unknown, never> = program",
      "void checked",
      "",
    ].join("\n"),
  )
  await Bun.write(
    tsconfig,
    `${JSON.stringify(
      {
        compilerOptions: {
          strict: true,
          noEmit: true,
          allowJs: true,
          checkJs: true,
          lib: ["ESNext"],
          target: "ESNext",
          module: "Preserve",
          moduleResolution: "Bundler",
          allowImportingTsExtensions: true,
          skipLibCheck: true,
          types: ["bun"],
          paths: {
            "opencode-drive": [join(packageRoot, "src", "index.ts")],
            "opencode-drive/*": [join(packageRoot, "src", "*")],
            effect: [join(effectRoot, "dist", "index.d.ts")],
            "effect/*": [
              join(effectRoot, "dist", "*.d.ts"),
              join(effectRoot, "dist", "*", "index.d.ts"),
            ],
          },
        },
        files: [contractFile],
      },
      undefined,
      2,
    )}\n`,
  )
  const child = Bun.spawn(
    [process.execPath, join(compilerRoot, "lib", "tsgo.js"), "-p", tsconfig],
    {
      cwd: root,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    },
  )
  const [status, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  if (status === 0) return
  const diagnostics = [stdout, stderr]
    .map((value) => value.trim())
    .filter(Boolean)
    .join("\n")
  throw new Error(diagnostics || `program type check failed with status ${status}`)
}

async function prepareRuntimeRoot(artifacts: string) {
  const root = join(resolve(artifacts), "script-runtime")
  const modules = join(root, "node_modules")
  await rm(root, { recursive: true, force: true })
  await mkdir(join(modules, "@types"), { recursive: true })
  await Promise.all([
    symlink(packageRoot, join(modules, "opencode-drive"), linkType),
    symlink(effectRoot, join(modules, "effect"), linkType),
    symlink(bunTypesRoot, join(modules, "@types", "bun"), linkType),
    symlink(bunRuntimeTypesRoot, join(modules, "bun-types"), linkType),
  ])
  return root
}

const linkType = process.platform === "win32" ? "junction" : "dir"
