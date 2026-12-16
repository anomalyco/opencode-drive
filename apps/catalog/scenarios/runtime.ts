import { Effect } from "effect"
import { Tool, llm, tool, tui } from "opencode-drive"
import type { HostsContext, HostsOptions } from "opencode-drive/driver"

export const catalogViewport = { cols: 118, rows: 34 } as const

export function catalogHosts() {
  return {
    tui: tui({ viewport: catalogViewport }),
    client: tui({ viewport: catalogViewport, open: "manual" }),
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

export type CatalogHosts = ReturnType<typeof catalogHosts>
export type CatalogHostApis = HostsContext<CatalogHosts>["hosts"]
export type CatalogContext = HostsContext<CatalogHosts>
export type CatalogTui = CatalogHostApis["tui"]

export function catalogScenarioRuntime(options: {
  readonly opencode: string
  readonly theme?: string
  readonly git?: boolean
}): HostsOptions<CatalogHosts> {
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
    hosts: catalogHosts(),
    // Catalog captures persist canonical terminal frames; replay-v1 metadata in
    // the media directory is unused and only adds recording overhead.
    replay: false,
    tuiConfig: options.theme === undefined ? undefined : { theme: { name: options.theme } },
    opencode: { dev: options.opencode },
  }
}
