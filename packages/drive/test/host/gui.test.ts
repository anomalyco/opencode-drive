import { chmod, mkdtemp, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { OpenCodeDriver, gui } from "../../src/index.js"
import { runMediaDirectory } from "../../src/instance/media.js"
import { readReplay } from "../../src/replay/node.js"
import type { Observation, StepRecorder } from "../../src/index.js"
import type { GuiInstance } from "../../src/host/gui.js"
import type { Frontend } from "../../src/client/protocol.js"

const fakeOpenCode = [
  process.execPath,
  resolve("test", "fixtures", "fake-opencode.ts"),
  "no-llm-request",
]

const temporary = Effect.acquireRelease(
  Effect.promise(() => mkdtemp(join(tmpdir(), "opencode-drive-gui-"))),
  (path) => Effect.promise(() => rm(path, { recursive: true, force: true })),
)

const fakeRuneBinary = (
  root: string,
  name: string,
  marker?: string,
) =>
  Effect.promise(async () => {
    const binary = join(root, name)
    const markLine =
      marker === undefined ? "" : `export FAKE_RUNE_MARK=${marker}\n`
    await writeFile(
      binary,
      `#!/bin/sh\n${markLine}exec "${process.execPath}" "${resolve("test", "fixtures", "fake-rune.ts")}" "$@"\n`,
    )
    await chmod(binary, 0o755)
    return binary
  })

const readLaunch = (artifacts: string, id: string) =>
  Effect.promise(async () =>
    (await Bun.file(
      join(artifacts, "hosts", id, "rune", "launch.json"),
    ).json()) as {
      readonly pid: number
      readonly endpoint: string
      readonly registry: string
      readonly runeDirsRoot: string
      readonly opencodeDrive?: string
      readonly mark?: string
      readonly recording?: { readonly video: string; readonly fps: number }
      readonly handshake?: {
        readonly requiredCapabilities?: ReadonlyArray<string>
        readonly optionalCapabilities?: ReadonlyArray<string>
      }
    }
  )

const withEnv = <A, E, R>(
  values: Readonly<Record<string, string | undefined>>,
  effect: Effect.Effect<A, E, R>,
) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const previous: Record<string, string | undefined> = {}
      for (const [key, value] of Object.entries(values)) {
        previous[key] = process.env[key]
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      return previous
    }),
    () => effect,
    (previous) =>
      Effect.sync(() => {
        for (const [key, value] of Object.entries(previous)) {
          if (value === undefined) delete process.env[key]
          else process.env[key] = value
        }
      }),
  )

const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

const gone = (pid: number) =>
  Effect.promise(async () => {
    const deadline = Date.now() + 10_000
    while (alive(pid) && Date.now() < deadline) await Bun.sleep(50)
    return !alive(pid)
  })

function makeCaptureRecorder() {
  const registrations: Array<{
    readonly hostId: string
    readonly host: {
      readonly kind: string
      readonly surface?: "terminal" | "image"
      readonly meta?: unknown
    }
    readonly observe?: Effect.Effect<Observation, unknown>
  }> = []
  const recorder: StepRecorder = {
    register: (hostId, host, observe) =>
      Effect.sync(() => {
        registrations.push({
          hostId,
          host,
          ...(observe === undefined ? {} : { observe }),
        })
      }),
    unregister: () => Effect.void,
    step: (_action, apply) => apply,
    reserve: () => Effect.succeed({ index: -1 }),
    complete: () => Effect.void,
    settled: () => Effect.void,
    event: () => Effect.void,
  }
  return { recorder, registrations }
}

describe("gui host", () => {
  it.live(
    "starts an auto gui host, routes UI acts and queries to it, and reports compatibility",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const root = yield* temporary
          const binary = yield* fakeRuneBinary(root, "opencode-desktop")
          const captured = makeCaptureRecorder()
          const report = yield* OpenCodeDriver.useReport(
            {
              hosts: {
                desktop: gui({
                  binary,
                  env: { FAKE_RUNE_MARK: "auto" },
                  scale: 1,
                  theme: "light",
                }),
              },
              recorder: captured.recorder,
              opencode: { command: fakeOpenCode },
            },
            (ctx) =>
              Effect.gen(function* () {
                const registered = captured.registrations.find(
                  (entry) => entry.hostId === "desktop",
                )
                expect(registered?.host).toEqual({
                  kind: "opencode-desktop",
                  surface: "image",
                  meta: {
                    viewport: { width: 1280, height: 800 },
                    scale: 1,
                    theme: "light",
                  },
                })
                const manifestDir = join(
                  ctx.artifacts,
                  "hosts",
                  "desktop",
                  "drive",
                )
                const [manifestName] = yield* Effect.promise(() =>
                  readdir(manifestDir),
                )
                const manifest = yield* Effect.promise(() =>
                  Bun.file(join(manifestDir, manifestName!)).json(),
                )
                expect(manifest.display).toEqual({ scale: 1, theme: "light" })
                expect(manifest.recording).toBeUndefined()
                expect(registered?.observe).toBeDefined()
                const observation = yield* registered!.observe!
                expect(observation.kind).toBe("image")
                if (observation.kind === "image") {
                  expect(observation.png).toBeInstanceOf(Uint8Array)
                  expect(observation.png.byteLength).toBeGreaterThan(0)
                  expect(observation.snapshot).toMatchObject({
                    format: "opencode-ui-snapshot-v1",
                    nodes: expect.arrayContaining([
                      expect.objectContaining({ id: "prompt" }),
                    ]),
                  })
                }

                expect(yield* ctx.hosts.desktop.matches("Fake Rune")).toBe(true)
                yield* ctx.hosts.desktop.type("hello rune")
                yield* ctx.hosts.desktop.waitFor("hello rune")
                yield* ctx.act({
                  host: "desktop",
                  op: "press",
                  args: { key: "a", modifiers: { ctrl: true } },
                })
                yield* ctx.hosts.desktop.waitFor("[press a]")
                expect((yield* ctx.hosts.desktop.state()).focused.editor).toBe(
                  true,
                )
                expect(
                  (yield* ctx.hosts.desktop.snapshot()).nodes[0]?.id,
                ).toBe("prompt")
                expect(
                  (yield* ctx.hosts.desktop.getElement("prompt")).num,
                ).toBe(1)
                expect(
                  (yield* ctx.hosts.desktop.getNode("prompt")).role,
                ).toBe("textbox")

                const image = yield* ctx.hosts.desktop.captureImage()
                expect(image).toMatchObject({
                  format: "png",
                  width: 1,
                  height: 1,
                })
                const shot = yield* ctx.hosts.desktop.screenshot("desktop")
                expect(shot.endsWith("desktop.png")).toBe(true)

                yield* ctx.hosts.desktop.submit("submitted")
                yield* ctx.hosts.desktop.waitFor("submitted")
                yield* ctx.act({
                  host: "desktop",
                  op: "mouse",
                  args: { action: "move", x: 10, y: 20 },
                })
                yield* ctx.hosts.desktop.waitFor("[mouse move]")
                yield* ctx.act({
                  host: "desktop",
                  op: "resize",
                  args: { cols: 800, rows: 600 },
                })
                yield* ctx.hosts.desktop.waitFor("[resize 800x600]")
                yield* ctx.act({
                  host: "desktop",
                  op: "focus",
                  args: { target: 1 },
                })
                yield* ctx.hosts.desktop.waitFor("[focus 1]")
                yield* ctx.act({
                  host: "desktop",
                  op: "click",
                  args: { target: 1, position: { x: 5, y: 6 } },
                })
                yield* ctx.hosts.desktop.waitFor("[click 1]")
                yield* ctx.act({ host: "desktop", op: "enter" })
                yield* ctx.hosts.desktop.waitFor("[enter]")
                yield* ctx.act({
                  host: "desktop",
                  op: "arrow",
                  args: { direction: "down" },
                })
                yield* ctx.hosts.desktop.waitFor("[arrow down]")

                const launch = yield* readLaunch(ctx.artifacts, "desktop")
                expect(launch.mark).toBe("auto")
                expect(launch.registry).toBe(
                  join(ctx.artifacts, "hosts", "desktop", "drive"),
                )
                expect(launch.runeDirsRoot).toBe(
                  join(ctx.artifacts, "hosts", "desktop", "rune"),
                )
                expect(
                  yield* Effect.promise(() =>
                    Bun.file(
                      join(
                        ctx.artifacts,
                        "hosts",
                        "desktop",
                        "logs",
                        "rune.stdout.log",
                      ),
                    ).exists(),
                  ),
                ).toBe(true)
                return launch
              }),
          )
          expect(report.value.endpoint).toMatch(/^ws:\/\/127\.0\.0\.1:\d+$/)
          expect(report.report.compatibility).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                _tag: "Negotiated",
                endpoint: report.value.endpoint,
                role: "ui",
                server: { name: "fake-rune", version: "test" },
              }),
            ]),
          )
          expect(yield* gone(report.value.pid)).toBe(true)
        }),
      ),
    30_000,
  )

  it.live(
    "starts a manual gui host through env and can stop and start it again",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const root = yield* temporary
          const binary = yield* fakeRuneBinary(root, "opencode-desktop")
          yield* OpenCodeDriver.use(
            {
              hosts: {
                desktop: gui({
                  binary,
                  open: "manual",
                  env: { FAKE_RUNE_MARK: "manual" },
                }),
              },
              opencode: { command: fakeOpenCode },
            },
            (ctx) =>
              Effect.gen(function* () {
                expect(
                  yield* ctx.hosts.desktop.matches("Fake Rune").pipe(Effect.flip),
                ).toMatchObject({
                  _tag: "HostError",
                  host: "desktop",
                  reason: "not-open",
                })

                yield* ctx.act({
                  host: "env",
                  op: "start",
                  args: { host: "desktop" },
                })
                yield* ctx.hosts.desktop.submit("first")
                yield* ctx.hosts.desktop.waitFor("first")
                const first = yield* readLaunch(ctx.artifacts, "desktop")
                expect(first.mark).toBe("manual")

                yield* ctx.act({
                  host: "env",
                  op: "stop",
                  args: { host: "desktop" },
                })
                expect(yield* gone(first.pid)).toBe(true)
                expect(
                  yield* ctx.hosts.desktop.state().pipe(Effect.flip),
                ).toMatchObject({
                  _tag: "HostError",
                  host: "desktop",
                  reason: "not-open",
                })

                yield* ctx.act({
                  host: "env",
                  op: "start",
                  args: { host: "desktop" },
                })
                expect(yield* ctx.hosts.desktop.matches("Fake Rune")).toBe(true)
                yield* ctx.hosts.desktop.submit("second")
                yield* ctx.hosts.desktop.waitFor("second")
                const second = yield* readLaunch(ctx.artifacts, "desktop")
                expect(second.pid).not.toBe(first.pid)
                expect(second.endpoint).toMatch(/^ws:\/\/127\.0\.0\.1:\d+$/)
                expect(second.opencodeDrive).not.toBe(first.opencodeDrive)
                yield* ctx.act({
                  host: "env",
                  op: "stop",
                  args: { host: "desktop" },
                })
              }),
          )
        }),
      ),
    30_000,
  )

  it.live(
    "reports an unexpected Rune exit as a run failure",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const root = yield* temporary
          const binary = yield* fakeRuneBinary(root, "opencode-desktop")
          const failure = yield* OpenCodeDriver.use(
            {
              hosts: {
                desktop: gui({
                  binary,
                  env: { FAKE_RUNE_LIFETIME_MS: "1500" },
                }),
              },
              opencode: { command: fakeOpenCode },
            },
            () => Effect.never,
          ).pipe(
            Effect.timeoutOrElse({
              duration: 10_000,
              orElse: () =>
                Effect.die(new Error("Rune exit was not reported")),
            }),
            Effect.flip,
          )

          expect(failure).toMatchObject({
            _tag: "OpenCodeDriverError",
            operation: "gui.exit",
          })
          expect(failure.message).toContain('Rune desktop "desktop" exited with status 0')
        }),
      ),
    20_000,
  )

  it.live(
    "keeps Rune stderr in an unexpected gui exit error",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const root = yield* temporary
          const binary = join(root, "opencode-desktop")
          yield* Effect.promise(() =>
            writeFile(
              binary,
              `#!/bin/sh\necho "rune crash stderr" >&2\nexec "${process.execPath}" "${resolve("test", "fixtures", "fake-rune.ts")}" "$@"\n`,
            ).then(() => chmod(binary, 0o755)),
          )
          const trigger = join(root, "exit-trigger")
          const failure = yield* OpenCodeDriver.use(
            {
              hosts: {
                desktop: gui({
                  binary,
                  env: { FAKE_RUNE_EXIT_TRIGGER: trigger },
                }),
              },
              opencode: { command: fakeOpenCode },
            },
            () =>
              Effect.promise(() => Bun.write(trigger, "")).pipe(
                Effect.andThen(Effect.never),
              ),
          ).pipe(
            Effect.timeoutOrElse({
              duration: 10_000,
              orElse: () =>
                Effect.die(new Error("Rune exit was not reported")),
            }),
            Effect.flip,
          )

          expect(failure).toMatchObject({
            _tag: "OpenCodeDriverError",
            operation: "gui.exit",
          })
          expect(failure.message).toContain('Rune desktop "desktop" exited with status 0')
          expect(failure.message).toContain("rune crash stderr")
          expect(failure.message).not.toContain("OpenCode TUI")
        }),
      ),
    20_000,
  )

  it.live(
    "fails startup when Rune cannot negotiate and compatibility is required",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const root = yield* temporary
          const binary = yield* fakeRuneBinary(root, "opencode-desktop")
          const failure = yield* OpenCodeDriver.use(
            {
              hosts: {
                desktop: gui({
                  binary,
                  env: { FAKE_RUNE_NO_NEGOTIATE: "1" },
                }),
              },
              opencode: { command: fakeOpenCode, compatibility: "required" },
            },
            () => Effect.never,
          ).pipe(Effect.flip)

          expect(failure).toMatchObject({
            _tag: "HostError",
            host: "desktop",
            reason: "start-failed",
          })
          expect(failure.message).toContain("method not found")
        }),
      ),
    20_000,
  )

  it.effect("reports viewport, scale and theme metadata with Rune defaults", () =>
    Effect.sync(() => {
      expect(gui().meta).toEqual({
        viewport: { width: 1280, height: 800 },
        scale: 2,
        theme: "dark",
      })
      expect(
        gui({
          viewport: { width: 1024, height: 640 },
          scale: 1,
          theme: "light",
        }).meta,
      ).toEqual({
        viewport: { width: 1024, height: 640 },
        scale: 1,
        theme: "light",
      })
    }),
  )

  it.effect(
    "forwards focus and click objects and resolves numeric targets from one state read",
    () =>
      Effect.gen(function* () {
        const host = gui()
        const calls: Array<string> = []
        const element = {
          id: "prompt",
          num: 1,
          x: 0,
          y: 0,
          width: 10,
          height: 10,
        } as unknown as Frontend.Element
        const node = {
          id: "prompt",
          role: "textbox",
          element: 1,
        } as unknown as Frontend.SemanticNode
        let stateReads = 0
        const instance = {
          hostId: "desktop",
          ui: {
            state: () => {
              stateReads += 1
              return Effect.succeed({ focused: {}, elements: [element] })
            },
            focus: (target: Frontend.Element) => {
              calls.push(`focus ${target.num}`)
              return Effect.void
            },
            click: (
              target: Frontend.Element | Frontend.SemanticNode,
              position?: { readonly x: number; readonly y: number },
            ) => {
              const num = "element" in target ? target.element : target.num
              calls.push(
                `click ${num} ${position === undefined ? "" : `${position.x},${position.y}`}`,
              )
              return Effect.void
            },
          },
        } as unknown as GuiInstance

        yield* host.act(instance, "focus", { target: element })
        yield* host.act(instance, "click", { target: element })
        yield* host.act(instance, "click", {
          target: node,
          position: { x: 5, y: 6 },
        })
        yield* host.act(instance, "focus", { target: 1 })
        yield* host.act(instance, "click", {
          target: 1,
          position: { x: 2, y: 3 },
        })
        expect(calls).toEqual([
          "focus 1",
          "click 1 ",
          "click 1 5,6",
          "focus 1",
          "click 1 2,3",
        ])
        expect(stateReads).toBe(2)

        const missingFocus = yield* host
          .act(instance, "focus", { target: 2 })
          .pipe(Effect.flip)
        expect(missingFocus).toMatchObject({
          _tag: "UiWaitTimeoutError",
          operation: "focus",
          milliseconds: 0,
          message: "ui.focus target 2 is not in the current UI state",
        })
        const missingClick = yield* host
          .act(instance, "click", { target: 2 })
          .pipe(Effect.flip)
        expect(missingClick).toMatchObject({
          _tag: "UiWaitTimeoutError",
          operation: "click",
          milliseconds: 0,
        })
      }),
  )

  it.live(
    "observe() includes snapshot when available, omits it when unsupported, and propagates UiTimeoutError",
    () =>
      Effect.gen(function* () {
        const host = gui()
        const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
        const snapshot = {
          format: "opencode-ui-snapshot-v1",
          nodes: [],
        } as unknown as Frontend.SemanticSnapshot
        const instance = (
          snapshotEffect: Effect.Effect<Frontend.SemanticSnapshot, unknown>,
        ) =>
          ({
            hostId: "desktop",
            ui: {
              captureImage: () =>
                Effect.succeed({
                  format: "png",
                  width: 1,
                  height: 1,
                  scale: 1,
                  data: png,
                }),
              snapshot: () => snapshotEffect,
            },
          }) as unknown as GuiInstance

        const observed = yield* host.observe!(
          instance(Effect.succeed(snapshot)),
        )
        expect(observed).toEqual({
          kind: "image",
          png: new Uint8Array(Buffer.from(png, "base64")),
          snapshot,
        })

        const withoutSnapshot = yield* host.observe!(
          instance(
            Effect.fail(
              new OpenCodeDriver.UiCapabilityError({
                capability: "ui.snapshot",
                message: "ui.snapshot is not available",
              }),
            ),
          ),
        )
        expect(withoutSnapshot).toEqual({
          kind: "image",
          png: new Uint8Array(Buffer.from(png, "base64")),
        })

        const timeout = new OpenCodeDriver.UiTimeoutError({
          operation: "snapshot",
          milliseconds: 1,
          message: "ui.snapshot timed out",
        })
        const failure = yield* host
          .observe!(instance(Effect.fail(timeout)))
          .pipe(Effect.flip)
        expect(failure).toBe(timeout)
      }),
  )

  it.live(
    "takes the Rune target only from gui() options and ignores ambient GUI variables",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const root = yield* temporary
          const option = yield* fakeRuneBinary(root, "rune-option", "option")
          const ambient = yield* fakeRuneBinary(root, "rune-ambient", "ambient")

          const launchMark = (host: ReturnType<typeof gui>) =>
            OpenCodeDriver.use(
              {
                hosts: { desktop: host },
                opencode: { command: fakeOpenCode },
              },
              (ctx) =>
                readLaunch(ctx.artifacts, "desktop").pipe(
                  Effect.map((launch) => launch.mark),
                ),
            )

          expect(
            yield* withEnv(
              { OPENCODE_DRIVE_GUI: ambient, OPENCODE_DRIVE_GUI_FORCE: "1" },
              launchMark(gui({ binary: option })),
            ),
          ).toBe("option")

          const failure = yield* withEnv(
            { OPENCODE_DRIVE_GUI: ambient, OPENCODE_DRIVE_GUI_FORCE: "1" },
            launchMark(gui()).pipe(Effect.flip),
          )
          expect(failure).toMatchObject({
            _tag: "HostError",
            host: "desktop",
            reason: "start-failed",
          })
          expect(failure.message).toContain("gui() requires binary or checkout")
        }),
      ),
    30_000,
  )

  it.live(
    "records Rune native gui video with --export replay and --export video",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const root = yield* temporary
          const binary = yield* fakeRuneBinary(root, "opencode-desktop")
          const runGui = (
            exports: ReadonlyArray<"replay" | "video">,
            env: Record<string, string> = {
              FAKE_RUNE_MARK: "record",
              FAKE_RUNE_RECORDING_DURATION_MS: "250",
            },
          ) =>
            OpenCodeDriver.useReport(
              {
                keepArtifacts: true,
                hosts: {
                  desktop: gui({
                    binary,
                    env,
                    scale: 1,
                  }),
                },
                opencode: { command: fakeOpenCode },
              },
              (ctx) =>
                Effect.gen(function* () {
                  yield* ctx.hosts.desktop.waitFor("Fake Rune")
                  yield* ctx.hosts.desktop.submit("hello")
                  yield* ctx.hosts.desktop.waitFor("hello")
                  return ctx.artifacts
                }),
              { export: exports },
            )
          const cleanup = (artifacts: string) =>
            Effect.promise(async () => {
              const media = runMediaDirectory(artifacts)
              await rm(artifacts, { recursive: true, force: true })
              await rm(dirname(media), { recursive: true, force: true })
            }).pipe(Effect.ignore)

          const replayed = yield* runGui(["replay"])
          yield* Effect.addFinalizer(() => cleanup(replayed.value))
          const replayMedia = runMediaDirectory(replayed.value)
          expect(replayed.report.replay).toBe(
            join(replayMedia, `replay-${basename(replayed.value)}.replay.zip`),
          )
          expect(replayed.report.recordings).toEqual([])
          const launch = yield* readLaunch(replayed.value, "desktop")
          expect(launch.recording).toEqual({
            video: join(replayMedia, "recording-desktop.mp4"),
            fps: 30,
          })
          expect(launch.handshake?.requiredCapabilities).not.toContain("ui.recording.finish")
          expect(launch.handshake?.optionalCapabilities).toContain("ui.captureImage")
          expect(launch.handshake?.optionalCapabilities).toContain("ui.recording.finish")
          const archive = yield* readReplay(replayed.report.replay!)
          expect(archive.files).toContain("videos/desktop.mp4")
          expect(archive.files.some((entry) => entry.startsWith("shots/"))).toBe(false)
          expect(archive.replay.videos).toEqual([
            expect.objectContaining({
              host: "desktop",
              path: "videos/desktop.mp4",
              mime: "video/mp4",
              durationMs: 250,
            }),
          ])
          expect(typeof archive.replay.boot.observe.desktop?.videoAtMs).toBe("number")
          expect(
            typeof archive.replay.steps[0]?.observe.desktop?.videoAtMs,
          ).toBe("number")
          expect(archive.replay.boot.observe.desktop?.screenshot).toBeUndefined()
          expect(archive.readVideo("videos/desktop.mp4")?.byteLength).toBeGreaterThan(0)
          expect(
            yield* Effect.promise(() =>
              Bun.file(join(replayMedia, "recording-desktop.mp4")).exists(),
            ),
          ).toBe(false)

          const videoOnly = yield* runGui(["video"])
          yield* Effect.addFinalizer(() => cleanup(videoOnly.value))
          const videoMedia = runMediaDirectory(videoOnly.value)
          expect(videoOnly.report.replay).toBeUndefined()
          expect(videoOnly.report.recordings).toEqual([
            join(videoMedia, "recording-desktop.mp4"),
          ])
          const recording = videoOnly.report.recordings[0]!
          expect(yield* Effect.promise(() => Bun.file(recording).bytes())).not.toHaveLength(0)
          const ffprobe = Bun.which("ffprobe")
          if (ffprobe !== null) {
            const probed = Bun.spawnSync(
              [
                ffprobe,
                "-v",
                "error",
                "-select_streams",
                "v:0",
                "-show_entries",
                "stream=codec_name,pix_fmt",
                "-of",
                "json",
                recording,
              ],
              { stdout: "pipe", stderr: "pipe" },
            )
            expect(probed.exitCode, probed.stderr.toString()).toBe(0)
            const info = JSON.parse(probed.stdout.toString()) as {
              readonly streams: ReadonlyArray<{
                readonly codec_name: string
                readonly pix_fmt: string
              }>
            }
            expect(info.streams[0]).toMatchObject({
              codec_name: "h264",
              pix_fmt: "yuv420p",
            })
          }
        }),
      ),
    30_000,
  )

  it.live(
    "falls back to screenshot observations when Rune does not advertise ui.recording.finish",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const root = yield* temporary
          const binary = yield* fakeRuneBinary(root, "opencode-desktop")
          const run = yield* OpenCodeDriver.useReport(
            {
              keepArtifacts: true,
              hosts: {
                desktop: gui({
                  binary,
                  env: {
                    FAKE_RUNE_MARK: "fallback",
                    FAKE_RUNE_NO_RECORDING: "1",
                  },
                  scale: 1,
                }),
              },
              opencode: { command: fakeOpenCode },
            },
            (ctx) =>
              Effect.gen(function* () {
                yield* ctx.hosts.desktop.waitFor("Fake Rune")
                yield* ctx.hosts.desktop.submit("hello")
                yield* ctx.hosts.desktop.waitFor("hello")
                return ctx.artifacts
              }),
            { export: ["replay"] },
          )
          yield* Effect.addFinalizer(() =>
            Effect.promise(async () => {
              const media = runMediaDirectory(run.value)
              await rm(run.value, { recursive: true, force: true })
              await rm(dirname(media), { recursive: true, force: true })
            }).pipe(Effect.ignore),
          )
          expect(run.report.recordings).toEqual([])
          expect(run.report.replay).toBeDefined()
          const launch = yield* readLaunch(run.value, "desktop")
          expect(launch.recording).toEqual({
            video: join(runMediaDirectory(run.value), "recording-desktop.mp4"),
            fps: 30,
          })
          const archive = yield* readReplay(run.report.replay!)
          expect(archive.files.some((entry) => entry.startsWith("shots/"))).toBe(true)
          expect(archive.replay.videos).toBeUndefined()
          expect(archive.replay.boot.observe.desktop?.screenshot).toBeDefined()
          expect(archive.replay.boot.observe.desktop?.videoAtMs).toBeUndefined()
        }),
      ),
    30_000,
  )
})
