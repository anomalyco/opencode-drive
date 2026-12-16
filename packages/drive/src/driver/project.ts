import { rm } from "node:fs/promises"
import { join } from "node:path"
import * as Effect from "effect/Effect"
import {
  initializeInstance,
  prepareInstanceProject,
  projectDirectory,
} from "../instance/instance.js"
import { defaultConfig } from "../instance/default-config.js"
import type {
  JsonObject,
  OpenCodeConfig,
  OpenCodeTuiConfig,
  Project as ProjectDefinition,
  Setup,
} from "../project.js"
import type { PrepareContext } from "../host/types.js"
import { error } from "./error.js"

export interface Options {
  readonly project?: ProjectDefinition
  readonly config?: OpenCodeConfig
  readonly tui?: OpenCodeTuiConfig
  readonly setup?: Setup
  /** Retain the isolated artifact directory after the scope closes. */
  readonly keepArtifacts?: boolean
  /** Runs before the project is written, mutating the merged config. */
  readonly prepare?: ReadonlyArray<{
    readonly hostId: string
    readonly prepare: (ctx: PrepareContext) => Effect.Effect<void>
  }>
}

export interface Project {
  readonly artifacts: string
  readonly directory: string
}

const isJsonObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value)

function mergeConfig(target: OpenCodeConfig, source: OpenCodeConfig | undefined) {
  if (source === undefined) return target
  for (const [key, value] of Object.entries(source)) {
    const existing = target[key]
    if (isJsonObject(existing) && isJsonObject(value)) mergeConfig(existing, value)
    else target[key] = structuredClone(value)
  }
  return target
}

const readPreparedConfig = (
  artifacts: string,
  project: ProjectDefinition | undefined,
  config: OpenCodeConfig | undefined,
) =>
  Effect.tryPromise({
    try: async () => {
      const base: OpenCodeConfig = structuredClone(defaultConfig)
      const basePath = join(
        projectDirectory(artifacts),
        ".opencode",
        "opencode.jsonc",
      )
      const file = Bun.file(basePath)
      if (await file.exists()) {
        const parsed = Bun.JSONC.parse(await file.text()) as unknown
        if (isJsonObject(parsed)) {
          for (const key of Object.keys(base)) delete base[key]
          mergeConfig(base, parsed)
        }
      }
      const override = project?.files?.[".opencode/opencode.jsonc"]
      if (override !== undefined) {
        const text =
          typeof override === "string"
            ? override
            : new TextDecoder().decode(override)
        const parsed = Bun.JSONC.parse(text) as unknown
        if (isJsonObject(parsed)) {
          for (const key of Object.keys(base)) delete base[key]
          mergeConfig(base, parsed)
        }
      }
      return mergeConfig(base, config)
    },
    catch: (cause) => cause,
  })

export const make = Effect.fn("OpenCodeProject.make")(function* (
  options: Options = {},
) {
  const artifacts = yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: () => initializeInstance(),
      catch: (cause) => error("project.initialize", cause),
    }),
    (directory) =>
      options.keepArtifacts
        ? Effect.void
        : Effect.tryPromise({
            try: () => rm(directory, { recursive: true, force: true }),
            catch: () => undefined,
          }).pipe(Effect.ignore),
  )
  const prepare = options.prepare ?? []
  const config: OpenCodeConfig =
    prepare.length === 0
      ? { ...(options.config ?? {}) }
      : yield* readPreparedConfig(artifacts, options.project, options.config).pipe(
          Effect.mapError((cause) => error("host.prepare", cause)),
        )
  for (const step of prepare)
    yield* step
      .prepare({ config: config as Record<string, unknown>, hostId: step.hostId })
      .pipe(Effect.mapError((cause) => error("host.prepare", cause)))
  yield* prepareInstanceProject({
    artifacts,
    project: options.project,
    config,
    tui: options.tui,
    setup: options.setup,
  }).pipe(
    Effect.mapError((cause) => error("project.prepare", cause)),
  )
  return { artifacts, directory: projectDirectory(artifacts, options.project?.name) }
})

export * as OpenCodeProject from "./project.js"
