import { join } from "node:path"
import { Llm, OpenCodeDriver, llm, tui } from "opencode-drive"
import * as Effect from "effect/Effect"

export default OpenCodeDriver.use(
  {
    keepArtifacts: true,
    config: {
      test: { declared: true },
    },
    tuiConfig: {
      session: { new_location: "inherit" },
      keybinds: { "session.new": "ctrl+n" },
    },
    project: {
      git: true,
      files: {
        "src/seeded.ts": "export const seeded = true\n",
      },
    },
    setup: ({ fs, config, tuiConfig }) =>
      Effect.gen(function* () {
        config.autoupdate = false
        config.test = { ...config.test as Record<string, boolean>, setup: true }
        tuiConfig.theme = { name: "opencode", mode: "light" }
        yield* fs.writeFile("setup-seeded.txt", "included in baseline\n")
      }),
    hosts: {
      tui: tui(),
      llm: llm(),
    },
  },
  ({ artifacts, fs, hosts }) =>
    Effect.gen(function* () {
      const gitWriteError = yield* Effect.matchEffect(
        fs.writeFile(".GIT/config", "no"),
        {
          onFailure: (error) => Effect.succeed(String(error)),
          onSuccess: () => Effect.succeed(undefined),
        },
      )
      yield* hosts.tui.waitFor((state) => Effect.succeed(state.focused.editor))
      const editor = yield* hosts.tui.getElement(1)
      yield* hosts.tui.focus(editor)
      yield* hosts.tui.click(editor)
      yield* hosts.tui.submit("script-text")
      yield* hosts.llm.send(Llm.text("script response", { delay: 0, chunkSize: 3 }))
      const matches = yield* hosts.tui.matches("script-text")
      yield* hosts.tui.waitFor("script-text")
      yield* hosts.tui.screenshot("script-shot")
      const state = yield* hosts.tui.state()
      const frame = yield* hosts.tui.capture()
      yield* Effect.tryPromise(() =>
        Bun.write(
          join(artifacts, "script-result.json"),
          `${JSON.stringify({ focused: state.focused, frame: { cols: frame.cols, rows: frame.rows }, gitWriteError, matches }, undefined, 2)}\n`,
        ),
      )
    }),
)
