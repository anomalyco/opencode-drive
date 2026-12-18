import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Ref from "effect/Ref"
import * as Scope from "effect/Scope"
import type { Frontend, Terminal } from "../client/protocol.js"
import type { Recording } from "../driver/client.js"
import type { ReplayStoreError } from "../replay/store.js"
import * as OpenCodeTui from "../driver/client.js"
import * as OpenCodeUi from "../driver/ui.js"
import type * as SimulationConnector from "../simulation/connector.js"
import * as SimulationConnectorLayer from "../simulation/connector.js"
import {
  HostError,
  type Host,
  type HostContext,
  type QueryContext,
} from "./types.js"

export interface TuiHostOptions {
  readonly viewport?: Frontend.ResizeParams
  /** Show recent semantic key presses in screenshots and exported videos. */
  readonly keypressOverlay?: boolean
  /** Animate real mouse input in exported videos when video is exported. */
  readonly pointerOverlay?: boolean | import("../recording/pointer.js").PointerOverlayOptions
  readonly open?: "auto" | "manual"
}

type OpenOf<O extends TuiHostOptions> = O extends { readonly open: "manual" }
  ? "manual"
  : "auto"

export type TuiOps = {
  readonly type: { readonly args: { readonly text: string }; readonly reply: void }
  readonly press: {
    readonly args: { readonly key: string; readonly modifiers?: Frontend.KeyModifiers }
    readonly reply: void
  }
  readonly enter: { readonly args?: never; readonly reply: void }
  readonly arrow: {
    readonly args: { readonly direction: Frontend.ArrowParams["direction"] }
    readonly reply: void
  }
  readonly focus: {
    readonly args: { readonly target: number | Frontend.Element }
    readonly reply: void
  }
  readonly click: {
    readonly args: {
      readonly target: number | Frontend.Element | Frontend.SemanticNode
      readonly position?: OpenCodeUi.Position
    }
    readonly reply: void
  }
  readonly mouse: { readonly args: Frontend.MouseParams; readonly reply: void }
  readonly resize: { readonly args: Frontend.ResizeParams; readonly reply: void }
  readonly submit: { readonly args: { readonly text: string }; readonly reply: void }
}

export type TuiError =
  | OpenCodeUi.OperationError
  | OpenCodeUi.UiPressError
  | OpenCodeUi.UiCapabilityError
  | OpenCodeUi.UiElementAmbiguousError
  | OpenCodeUi.UiNodeAmbiguousError
  | OpenCodeUi.WaitError
  | HostError

export interface TuiHelpers {
  submit(text: string): Effect.Effect<void, TuiError | HostError>
  type(text: string): Effect.Effect<void, TuiError | HostError>
  press(key: string, modifiers?: Frontend.KeyModifiers): Effect.Effect<void, TuiError | HostError>
  enter(): Effect.Effect<void, TuiError | HostError>
  arrow(direction: Frontend.ArrowParams["direction"]): Effect.Effect<void, TuiError | HostError>
  focus(target: number | Frontend.Element): Effect.Effect<void, TuiError | HostError>
  click(
    target: number | Frontend.Element | Frontend.SemanticNode,
    position?: OpenCodeUi.Position,
  ): Effect.Effect<void, TuiError | HostError>
  mouse(params: Frontend.MouseParams): Effect.Effect<void, TuiError | HostError>
  resize(size: Frontend.ResizeParams): Effect.Effect<void, TuiError | HostError>
}

export interface TuiBaseQueries {
  waitFor: <E = never>(
    target: string | OpenCodeUi.Predicate | OpenCodeUi.EffectPredicate<E>,
    options?: OpenCodeUi.WaitOptions,
  ) => Effect.Effect<
    Frontend.State,
    | OpenCodeUi.OperationError
    | OpenCodeUi.WaitError
    | OpenCodeUi.UiPredicateError
    | ReplayStoreError
    | E
    | HostError
  >
  getElement: (
    target: number | string | OpenCodeUi.ElementQuery,
    options?: OpenCodeUi.WaitOptions,
  ) => Effect.Effect<
    Frontend.Element,
    | OpenCodeUi.OperationError
    | OpenCodeUi.WaitError
    | OpenCodeUi.UiElementAmbiguousError
    | ReplayStoreError
    | HostError
  >
  getNode: (
    target: string | OpenCodeUi.SemanticQuery,
    options?: OpenCodeUi.WaitOptions,
  ) => Effect.Effect<
    Frontend.SemanticNode,
    | OpenCodeUi.SemanticOperationError
    | OpenCodeUi.WaitError
    | OpenCodeUi.UiNodeAmbiguousError
    | ReplayStoreError
    | HostError
  >
  state: () => Effect.Effect<Frontend.State, OpenCodeUi.OperationError | HostError>
  snapshot: () => Effect.Effect<Frontend.SemanticSnapshot, OpenCodeUi.SemanticOperationError | HostError>
  matches: (text: string) => Effect.Effect<boolean, OpenCodeUi.OperationError | HostError>
  capture: () => Effect.Effect<Terminal.CapturedFrame, OpenCodeUi.OperationError | HostError>
  screenshot: (name?: string) => Effect.Effect<string, OpenCodeUi.ScreenshotError | ReplayStoreError | HostError>
}

export type TuiRecording = Recording

export type TuiQueries = TuiBaseQueries & {
  readonly recording: TuiRecording
}

export interface TuiInstance {
  readonly hostId: string
  readonly ui: OpenCodeUi.TerminalUi
  readonly recording: TuiRecording
  readonly compatibility: SimulationConnector.EndpointCompatibility
  readonly beginStop: () => Effect.Effect<void>
  readonly close: () => Effect.Effect<void>
}

export type TuiHost<O extends TuiHostOptions = {}> = Host<
  TuiInstance,
  TuiOps,
  TuiQueries,
  TuiHelpers,
  OpenOf<O>,
  TuiError
> & {
  readonly surface: "terminal"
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
  return typeof target === "string" ? target : typeof target === "number" ? String(target) : "query"
}

function resolveElement(
  i: TuiInstance,
  operation: "focus" | "click",
  target: number,
): Effect.Effect<Frontend.Element, OpenCodeUi.OperationError | OpenCodeUi.UiWaitTimeoutError> {
  return Effect.gen(function* () {
    const state = yield* i.ui.state()
    const element = state.elements.find((candidate) => candidate.num === target)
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

export function tui(
  options: TuiHostOptions & { readonly open: "manual" },
): TuiHost<{ readonly open: "manual" }>
export function tui(options?: TuiHostOptions): TuiHost
export function tui(
  options?: TuiHostOptions,
): TuiHost<{ readonly open: "manual" }> | TuiHost {
  // Numeric click/focus targets resolved by refineAction for replay recording
  // are reused by act so each action performs one state lookup.
  const refinedElements = new WeakMap<object, Frontend.Element>()
  const launchOptions: Omit<OpenCodeTui.TuiOptions, "record"> = {
    ...(options?.keypressOverlay === undefined ? {} : { keypressOverlay: options.keypressOverlay }),
    ...(options?.pointerOverlay === undefined ? {} : { pointerOverlay: options.pointerOverlay }),
    ...(options?.viewport === undefined ? {} : { viewport: options.viewport }),
  }

  const handlers: {
    [K in keyof TuiOps]: (
      i: TuiInstance,
      args: TuiOps[K]["args"],
    ) => Effect.Effect<void, TuiError>
  } = {
    type: (i, args) => i.ui.type(args.text).pipe(Effect.asVoid),
    press: (i, args) => i.ui.press(args.key, args.modifiers).pipe(Effect.asVoid),
    enter: (i) => i.ui.enter().pipe(Effect.asVoid),
    arrow: (i, args) => i.ui.arrow(args.direction).pipe(Effect.asVoid),
    focus: (i, args) => {
      const target = args.target
      const cached =
        typeof target === "number" ? refinedElements.get(args) : undefined
      return (typeof target === "number"
        ? cached === undefined
          ? resolveElement(i, "focus", target)
          : Effect.succeed(cached)
        : Effect.succeed(target)
      ).pipe(
        Effect.flatMap((element) => i.ui.focus(element)),
        Effect.asVoid,
      )
    },
    click: (i, args) => {
      const target = args.target
      const cached =
        typeof target === "number" ? refinedElements.get(args) : undefined
      const resolved: Effect.Effect<
        Frontend.Element | Frontend.SemanticNode,
        OpenCodeUi.OperationError | OpenCodeUi.UiWaitTimeoutError
      > =
        typeof target === "number"
          ? cached === undefined
            ? resolveElement(i, "click", target)
            : Effect.succeed(cached)
          : Effect.succeed(target)
      return resolved.pipe(
        Effect.flatMap((element) => i.ui.click(element, args.position)),
        Effect.asVoid,
      )
    },
    mouse: (i, args) => i.ui.mouse(args).pipe(Effect.asVoid),
    resize: (i, args) => i.ui.resize(args).pipe(Effect.asVoid),
    submit: (i, args) => i.ui.submit(args.text).pipe(Effect.asVoid),
  }

  function act<K extends keyof TuiOps>(
    i: TuiInstance,
    op: K,
    args: TuiOps[K]["args"],
  ): Effect.Effect<void, TuiError> {
    const handler = handlers[op]
    if (handler === undefined)
      return Effect.fail(
        new HostError({
          host: i.hostId,
          reason: "unknown-op",
          message: `host "${i.hostId}" does not support op "${op}"`,
        }),
      )
    return handler(i, args)
  }

  const base: Omit<TuiHost, "open"> = {
    kind: "opencode-tui",
    surface: "terminal",
    lifecycle: true,
    meta: {
      ...(options?.viewport === undefined ? {} : { viewport: options.viewport }),
      keypressOverlay: options?.keypressOverlay === true,
      pointerOverlay:
        options?.pointerOverlay === true ||
        (typeof options?.pointerOverlay === "object" &&
          options.pointerOverlay !== null),
    },
    start: (ctx: HostContext) =>
      Effect.gen(function* () {
        const parentScope = yield* Scope.Scope
        const scope = yield* Scope.fork(parentScope)
        // Replay implies video: a replay records every surface host so viewers
        // can seek straight to the settled frame.
        const recordVideo =
          ctx.exports.includes("video") || ctx.exports.includes("replay")
        const started = yield* Effect.gen(function* () {
          const connector = yield* SimulationConnectorLayer.Service
          return yield* OpenCodeTui.make(
            ctx.instance,
            ctx.hostId,
            { ...launchOptions, record: recordVideo },
            connector,
            ctx.compatibility,
          )
        }).pipe(
          Effect.provide(SimulationConnectorLayer.layer),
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
        ctx.reportCompatibility?.(started.compatibility)
        // The exported TUI video trims blank startup, so its t=0 is the moment
        // the UI first appears (when start() finishes waiting for the editor).
        if (recordVideo && ctx.markVideoStart !== undefined)
          yield* ctx.markVideoStart().pipe(
            Effect.mapError(
              (cause) =>
                new HostError({
                  host: ctx.hostId,
                  reason: "start-failed",
                  message: messageOf(cause),
                }),
            ),
          )
        const recordingHandle = started._recording
        if (recordingHandle !== undefined) {
          ctx.addRecording?.({
            path: recordingHandle.path,
            timeline: recordingHandle.timeline,
            mime: "video/mp4",
            finish: recordingHandle.finish,
          })
        }
        const stopping = yield* Ref.make(false)
        yield* started._exitCode.pipe(
          Effect.flatMap((status) =>
            Ref.get(stopping).pipe(
              Effect.flatMap((stopping) => {
                if (stopping || ctx.reportUnexpectedExit === undefined)
                  return Effect.void
                return started._stderrTail.pipe(
                  Effect.flatMap((tail) => {
                    const detail = tail.trim()
                    return ctx.reportUnexpectedExit?.({
                      hostId: ctx.hostId,
                      kindLabel: "OpenCode TUI",
                      status,
                      ...(detail === "" ? {} : { detail }),
                    }) ?? Effect.void
                  }),
                )
              }),
            ),
          ),
          Effect.catchCause(() => Effect.void),
          Effect.forkIn(scope),
        )
        return {
          hostId: ctx.hostId,
          ui: started.ui,
          recording: started.recording,
          compatibility: started.compatibility,
          beginStop: () => Ref.set(stopping, true),
          close: () => Scope.close(scope, Exit.void),
        } satisfies TuiInstance
      }),
    act,
    refineAction: (i, op, args) => {
      if (
        (op !== "focus" && op !== "click") ||
        typeof args !== "object" ||
        args === null
      )
        return Effect.succeed(undefined)
      const target = "target" in args ? args.target : undefined
      if (typeof target !== "number") return Effect.succeed(undefined)
      return Effect.gen(function* () {
        const state = yield* i.ui.state()
        const element = state.elements.find((candidate) => candidate.num === target)
        if (element === undefined) return undefined
        refinedElements.set(args, element)
        const node = yield* i.ui
          .snapshot()
          .pipe(
            Effect.map((snapshot) =>
              snapshot.nodes.find((candidate) => candidate.element === element.num),
            ),
            Effect.catchCause(() => Effect.succeed(undefined)),
          )
        return Object.assign({}, args, {
          resolved: {
            id: element.id,
            ...(node === undefined
              ? {}
              : {
                  role: node.role,
                  ...(node.label === undefined ? {} : { label: node.label }),
                }),
          },
        })
      }).pipe(Effect.catchCause(() => Effect.succeed(undefined)))
    },
    observe: (i) =>
      Effect.gen(function* () {
        const frame = yield* i.ui.capture()
        return { kind: "terminal", frame } as const
      }),
    stop: (i) =>
      Effect.gen(function* () {
        yield* i.beginStop()
        // Closing the scope flushes the timeline before the socket and process;
        // settlement exports the MP4 outside the foreground act lock.
        yield* i.close()
      }),
    queries: (i: TuiInstance, ctx: QueryContext) => {
      const base: TuiBaseQueries = {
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
        capture: () => i.ui.capture(),
        screenshot: (name) =>
          Effect.suspend(() => {
            const settled = ctx.settled(
              name === undefined ? "screenshot" : `screenshot ${name}`,
            )
            return i.ui.screenshot(name).pipe(Effect.tap(() => settled))
          }),
      }
      return { ...base, recording: i.recording }
    },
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
  }
  if (options?.open === "manual") return { ...base, open: "manual" }
  return { ...base, open: "auto" }
}
