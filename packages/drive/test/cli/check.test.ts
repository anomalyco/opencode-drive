import { describe, expect, test } from "vitest"
import { effectScriptHint } from "../../src/cli/check.js"

const promiseDiagnostic = (line: number) =>
  `/tmp/drive.ts:${line}:10 - error TS2322: Type 'Promise<void>' is not assignable to type 'Effect<void>'.`

describe("Effect script check hints", () => {
  test.each([
    [
      'OpenCodeDriver.use({ hosts: {} }, async ({ hosts }) => { await hosts.tui.submit("Hello") })',
      "({ hosts }) =>",
    ],
    [
      'OpenCodeDriver.use({ hosts: {}, setup: () => Promise.resolve() }, () => Effect.void)',
      "setup: ({ fs }) => fs.writeFile",
    ],
    [
      'OpenCodeDriver.use({ hosts: {} }, ({ hosts }) => hosts.tui.waitFor(() => Promise.resolve(false)))',
      "ui.waitFor((state) => Effect.succeed",
    ],
  ])("describes the failing Promise callback", (callback, expected) => {
    const source = `import { OpenCodeDriver } from "opencode-drive"\n${callback}\n`
    expect(effectScriptHint(source, promiseDiagnostic(2))).toContain(expected)
  })

  test("ignores Promise diagnostics on unrelated source lines", () => {
    const source = [
      'import { OpenCodeDriver } from "opencode-drive"',
      "// async ({ hosts }) => {}",
      "const value: Effect.Effect<void> = Promise.resolve()",
      "OpenCodeDriver.use({ hosts: {} }, () => Effect.void)",
    ].join("\n")
    expect(effectScriptHint(source, promiseDiagnostic(3))).toBeUndefined()
  })
})
