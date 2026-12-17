import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Ref from "effect/Ref"
import * as Scope from "effect/Scope"
import type { Frontend, Image } from "../client/protocol.js"
import * as OpenCodeRune from "../driver/rune.js"
import * as OpenCodeUi from "../driver/ui.js"
import type { EndpointCompatibility } from "../simulation/connector.js"
import type { TuiBaseQueries, TuiError, TuiHelpers, TuiOps } from "./tui.js"
import {
  HostError,
  type Host,
  type HostContext,
  type QueryContext,
} from "./types.js"

export interface GuiHostOptions {
  /** A built `opencode-desktop` executable from `anomalyco/rune-desktop`. */
  readonly binary?: string
  /** A `rune-desktop` checkout to build and run. Ignored when `binary` is set. */
  readonly checkout?: string
  /** The window's size in points. Defaults to 1280 by 800. */
  readonly viewport?: { readonly width: number; readonly height: number }
  /** Device pixels per point. Defaults to 2. */
  readonly scale?: number
  /** The system appearance Rune draws in. Defaults to dark. */
  readonly theme?: "dark" | "light"
  readonly open?: "auto" | "manual"
  /** Additional environment variables for Rune. */
  readonly env?: Readonly<Record<string, string>>
  /** Startup deadline in milliseconds, including a checkout build. */
  readonly timeout?: number
}

type OpenOf<O extends GuiHostOptions> = O extends { readonly open: "manual" }
  ? "manual"
  : "auto"

export type GuiOps = TuiOps
export type GuiError = TuiError
export type GuiHelpers = TuiHelpers

export type GuiQueries = Omit<TuiBaseQueries, "capture"> & {
  readonly captureImage: () => Effect.Effect<
    Image.CapturedFrame,
    OpenCodeUi.OperationError | HostError
  >
}

export interface GuiInstance {
  readonly hostId: string
  readonly ui: OpenCodeUi.ImageUi
  readonly compatibility: EndpointCompatibility
  readonly beginStop: () => Effect.Effect<void>
  readonly close: () => Effect.Effect<void>
}

export type GuiHost<O extends GuiHostOptions = {}> = Host<
  GuiInstance,
  GuiOps,
  GuiQueries,
  GuiHelpers,
  OpenOf<O>,
  GuiError
> & {
  readonly surface: "image"
  readonly lifecycle: true
}

function messageOf(cause: unknown): string {
  if (cause instanceof Error) return cause.message
  if (typeof cause === "object" && cause !== null && "message" in cause) {
    const message = (cause as { readonly message: unknown }).message
    if (typeof message === "string") return message
  }
  return String(cause)
}

function describeTarget(target: unknown): string {
  return typeof target === "string"
    ? target
    : typeof target === "number"
      ? String(target)
      : "query"
}

const DEFAULT_VIEWPORT = { width: 1280, height: 800 } as const
const DEFAULT_SCALE = 2
const DEFAULT_THEME = "dark"

function resolveElement(
  i: GuiInstance,
  operation: "focus" | "click",
  target: number,
): Effect.Effect<Frontend.Element, OpenCodeUi.OperationError | OpenCodeUi.UiWaitTimeoutError> {
  return Effect.gen(function* () {
    const state = yield* i.ui.state()
    const element = state.elements.find(
      (candidate) => candidate.num === target,
    )
    if (element === undefined)
      return yield* Effect.fail(
        new OpenCodeUi.UiWaitTimeoutError({
          operation,
          milliseconds: 0,
          message: `ui.${operation} target ${target} is not in the current UI state`,
        }),
      )
    return element
  })
}

function exitStatus(cause: unknown): number {
  return cause instanceof OpenCodeRune.RuneLaunchError &&
    cause.exitCode !== undefined
    ? cause.exitCode
    : 1
}

function runeExitDetail(cause: unknown): string | undefined {
  const status = exitStatus(cause)
  const message = messageOf(cause)
  const marker = `exited with status ${status}\n\n`
  const index = message.indexOf(marker)
  const detail = (index === -1 ? message : message.slice(index + marker.length)).trim()
  return detail === "" ? undefined : detail
}

export function gui<const O extends GuiHostOptions = {}>(
  options?: O,
): GuiHost<O> {
  function act<K extends keyof GuiOps & string>(
    i: GuiInstance,
    op: K,
    args: GuiOps[K]["args"],
  ): Effect.Effect<void, GuiError> {
    switch (op) {
      case "type":
        return i.ui
          .type((args as GuiOps["type"]["args"]).text)
          .pipe(Effect.asVoid)
      case "press": {
        const pressArgs = args as GuiOps["press"]["args"]
        return i.ui
          .press(pressArgs.key, pressArgs.modifiers)
          .pipe(Effect.asVoid)
      }
      case "enter":
        return i.ui.enter().pipe(Effect.asVoid)
      case "arrow":
        return i.ui
          .arrow((args as GuiOps["arrow"]["args"]).direction)
          .pipe(Effect.asVoid)
      case "focus": {
        const target = (args as GuiOps["focus"]["args"]).target
        return (typeof target === "number"
          ? resolveElement(i, "focus", target)
          : Effect.succeed(target)
        ).pipe(
          Effect.flatMap((element) => i.ui.focus(element)),
          Effect.asVoid,
        )
      }
      case "click": {
        const clickArgs = args as GuiOps["click"]["args"]
        const target = clickArgs.target
        const resolved: Effect.Effect<
          Frontend.Element | Frontend.SemanticNode,
          OpenCodeUi.OperationError | OpenCodeUi.UiWaitTimeoutError
        > =
          typeof target === "number"
            ? resolveElement(i, "click", target)
            : Effect.succeed(target)
        return resolved.pipe(
          Effect.flatMap((element) => i.ui.click(element, clickArgs.position)),
          Effect.asVoid,
        )
      }
      case "mouse":
        return i.ui.mouse(args as Frontend.MouseParams).pipe(Effect.asVoid)
      case "resize":
        return i.ui.resize(args as Frontend.ResizeParams).pipe(Effect.asVoid)
      case "submit":
        return i.ui
          .submit((args as GuiOps["submit"]["args"]).text)
          .pipe(Effect.asVoid)
      default:
        return Effect.fail(
          new HostError({
            host: i.hostId,
            reason: "unknown-op",
            message: `host "${i.hostId}" does not support op "${String(op)}"`,
          }),
        )
    }
  }

  return {
    kind: "opencode-desktop",
    surface: "image",
    open: (options?.open === "manual" ? "manual" : "auto") as OpenOf<O>,
    lifecycle: true,
    meta: {
      viewport: options?.viewport ?? DEFAULT_VIEWPORT,
      scale: options?.scale ?? DEFAULT_SCALE,
      theme: options?.theme ?? DEFAULT_THEME,
    },
    start: (ctx: HostContext) =>
      Effect.gen(function* () {
        const parentScope = yield* Scope.Scope
        const scope = yield* Scope.fork(parentScope)
        const launchOptions: OpenCodeRune.RuneOptions = {
          id: ctx.hostId,
          ...(options?.binary === undefined ? {} : { binary: options.binary }),
          ...(options?.checkout === undefined ? {} : { checkout: options.checkout }),
          ...(options?.viewport === undefined
            ? {}
            : { viewport: options.viewport }),
          ...(options?.scale === undefined ? {} : { scale: options.scale }),
          ...(options?.theme === undefined ? {} : { theme: options.theme }),
          ...(options?.env === undefined ? {} : { env: options.env }),
          ...(options?.timeout === undefined ? {} : { timeout: options.timeout }),
          compatibility: ctx.compatibility,
        }
        const launched = yield* OpenCodeRune.launch(
          ctx.instance,
          launchOptions,
        ).pipe(
          Effect.provideService(Scope.Scope, scope),
          Effect.mapError(
            (cause) =>
              new HostError({
                host: ctx.hostId,
                reason: "start-failed",
                message: messageOf(cause),
              }),
          ),
          Effect.onError(() => Scope.close(scope, Exit.void)),
        )
        ctx.reportCompatibility?.(launched.compatibility)
        const stopping = yield* Ref.make(false)
        yield* launched.failure.pipe(
          Effect.catch((cause) =>
            Ref.get(stopping).pipe(
              Effect.flatMap((stopping) => {
                if (stopping || ctx.reportUnexpectedExit === undefined)
                  return Effect.void
                const detail = runeExitDetail(cause)
                return ctx.reportUnexpectedExit({
                  hostId: ctx.hostId,
                  kindLabel: "Rune desktop",
                  status: exitStatus(cause),
                  ...(detail === undefined ? {} : { detail }),
                })
              }),
            ),
          ),
          Effect.catchCause(() => Effect.void),
          Effect.forkIn(scope),
        )
        return {
          hostId: ctx.hostId,
          ui: launched.ui,
          compatibility: launched.compatibility,
          beginStop: () => Ref.set(stopping, true),
          close: () =>
            Effect.gen(function* () {
              yield* launched.stop
              yield* Scope.close(scope, Exit.void)
            }),
        } satisfies GuiInstance
      }),
    act,
    observe: (i) =>
      Effect.gen(function* () {
        const frame = yield* i.ui.captureImage()
        const png = new Uint8Array(Buffer.from(frame.data, "base64"))
        const snapshot = yield* i.ui.snapshot().pipe(
          Effect.catchTag("UiCapabilityError", () =>
            Effect.succeed(undefined as Frontend.SemanticSnapshot | undefined),
          ),
        )
        return snapshot === undefined
          ? ({ kind: "image", png } as const)
          : ({ kind: "image", png, snapshot } as const)
      }),
    stop: (i) =>
      Effect.gen(function* () {
        yield* i.beginStop()
        yield* i.close()
      }),
    queries: (i: GuiInstance, ctx: QueryContext) =>
      ({
        waitFor: (target, options) =>
          Effect.suspend(() => {
            // Capture the settle cutoff when the wait begins, not after it ends.
            const settled = ctx.settled(`waitFor ${describeTarget(target)}`)
            return i.ui
              .waitFor(target, options)
              .pipe(Effect.tap(() => settled))
          }),
        getElement: (target, options) =>
          Effect.suspend(() => {
            const settled = ctx.settled(`getElement ${describeTarget(target)}`)
            return i.ui
              .getElement(target, options)
              .pipe(Effect.tap(() => settled))
          }),
        getNode: (target, options) =>
          Effect.suspend(() => {
            const settled = ctx.settled(`getNode ${describeTarget(target)}`)
            return i.ui
              .getNode(target, options)
              .pipe(Effect.tap(() => settled))
          }),
        state: () => i.ui.state(),
        snapshot: () => i.ui.snapshot(),
        matches: (text) => i.ui.matches(text),
        captureImage: () => i.ui.captureImage(),
        screenshot: (name) =>
          Effect.suspend(() => {
            const settled = ctx.settled(
              name === undefined ? "screenshot" : `screenshot ${name}`,
            )
            return i.ui.screenshot(name).pipe(Effect.tap(() => settled))
          }),
      }) satisfies GuiQueries,
    helpers: (bound) => ({
      submit: (text) => bound("submit", { text }),
      type: (text) => bound("type", { text }),
      press: (key, modifiers) =>
        bound("press", modifiers === undefined ? { key } : { key, modifiers }),
      enter: () => bound("enter"),
      arrow: (direction) => bound("arrow", { direction }),
      focus: (target) => bound("focus", { target }),
      click: (target, position) =>
        bound("click", position === undefined ? { target } : { target, position }),
      mouse: (params) => bound("mouse", params),
      resize: (size) => bound("resize", size),
    }),
  } satisfies GuiHost<O>
}
