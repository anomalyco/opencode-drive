import { Effect } from "effect"
import { Tool, llm, tool, tui, type StaticToolHost, type TuiHost } from "opencode-drive"
import type { HostsContext, HostsOptions } from "opencode-drive/driver"

export const catalogViewport = { cols: 118, rows: 34 } as const

export type CatalogTuiHost<Manual extends boolean = false> = TuiHost<
  Manual extends true
    ? { readonly viewport: typeof catalogViewport; readonly open: "manual" }
    : { readonly viewport: typeof catalogViewport }
>

export type CatalogHosts<Manual extends boolean = false> = {
  readonly tui: CatalogTuiHost<Manual>
  readonly llm: ReturnType<typeof llm>
  readonly shell: StaticToolHost<"shell">
  readonly websearch: StaticToolHost<"websearch">
}

export function catalogHosts<const Manual extends boolean = false>(options?: {
  readonly manualTui?: Manual
}): CatalogHosts<Manual> {
  const host = (options?.manualTui === true
    ? tui({ viewport: catalogViewport, open: "manual" })
    : tui({ viewport: catalogViewport })) as CatalogTuiHost<Manual>
  return {
    tui: host,
    llm: llm(),
    shell: tool("shell", {
      handle: ({ input, progress }) =>
        Effect.gen(function* () {
          yield* progress(`streamed output: ${input.command}\n`)
          yield* Effect.sleep(1_500)
          if (input.command.includes("fail")) {
            return yield* new Tool.Failure({ message: "catalog shell failure" })
          }
          return { output: "catalog shell success\n", exit: 0 }
        }),
    }),
    websearch: tool("websearch", {
      handle: () => Effect.fail(new Tool.Failure({ message: "catalog web search provider failure" })),
    }),
  }
}

export type CatalogHostsDefault = CatalogHosts<false>
export type CatalogHostApis = HostsContext<CatalogHostsDefault>["hosts"]
export type CatalogContext<Manual extends boolean = false> = HostsContext<CatalogHosts<Manual>>
export type CatalogTui = CatalogHostApis["tui"]

export function catalogScenarioRuntime(options: {
  readonly opencode: string
  readonly theme?: string
  readonly git?: boolean
  readonly manualTui: true
}): HostsOptions<CatalogHosts<true>>
export function catalogScenarioRuntime(options: {
  readonly opencode: string
  readonly theme?: string
  readonly git?: boolean
  readonly manualTui?: false
}): HostsOptions<CatalogHostsDefault>
export function catalogScenarioRuntime(options: {
  readonly opencode: string
  readonly theme?: string
  readonly git?: boolean
  readonly manualTui?: boolean
}): HostsOptions<CatalogHosts<true>> | HostsOptions<CatalogHostsDefault> {
  return {
    project: {
      git: options.git,
      files: {
        ...(options.git ? { ".gitignore": ".opencode/\n" } : {}),
        "fixture.txt": "before\n",
        "src/ledger.ts": [
          "export const credits = [8, 13, 21]",
          "export const total = credits.reduce((sum, value) => sum + value, 0)",
          "",
        ].join("\n"),
      },
    },
    config: {
      autoupdate: false,
      permissions: [
        { action: "*", resource: "*", effect: "ask" },
        { action: "shell", resource: "*", effect: "allow" },
        { action: "subagent", resource: "*", effect: "allow" },
      ],
      agents: {
        reviewer: { description: "Reviews deterministic UI fixtures", mode: "primary" },
        researcher: { description: "Explores fixture source code", mode: "subagent" },
      },
    },
    hosts: options.manualTui === true
      ? catalogHosts({ manualTui: true })
      : catalogHosts(),
    // Catalog captures persist canonical terminal frames; replay-v1 metadata in
    // the media directory is unused and only adds recording overhead.
    replay: false,
    tuiConfig: options.theme === undefined ? undefined : { theme: { name: options.theme } },
    opencode: { dev: options.opencode },
  } as HostsOptions<CatalogHosts<true>> | HostsOptions<CatalogHostsDefault>
}
