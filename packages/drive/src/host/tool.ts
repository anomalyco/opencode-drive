import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Option from "effect/Option"
import * as Scope from "effect/Scope"
import { error as driverError, type OpenCodeDriverError } from "../driver/error.js"
import * as ToolController from "../tool/controller.js"
import * as Tool from "../tool/index.js"
import {
  HostError,
  type Host,
  type HostContext,
  type StepRecorder,
} from "./types.js"

export type StaticToolName = Tool.Name
export type DynamicToolSpec = Tool.DynamicRegistration
export type StaticToolResult<Name extends Tool.Name> = Tool.ToolTypes[Name]["result"]
export type StaticToolInput<Name extends Tool.Name> = Tool.ToolTypes[Name]["input"]
export type DynamicToolInput = Tool.Invocation["input"]

export type StaticToolError = Tool.ControlError | HostError
export type DynamicToolError = Tool.LifecycleError | HostError

export type StaticToolOps<Name extends Tool.Name> = {
  readonly progress: {
    readonly args: { readonly call: string; readonly value: string | StaticToolResult<Name> }
    readonly reply: void
  }
  readonly succeed: {
    readonly args: { readonly call: string; readonly result: StaticToolResult<Name> }
    readonly reply: void
  }
  readonly fail: {
    readonly args: { readonly call: string; readonly error: string }
    readonly reply: void
  }
}

export type DynamicToolOps = {
  readonly progress: {
    readonly args: { readonly call: string; readonly value: Tool.Progress }
    readonly reply: void
  }
  readonly succeed: {
    readonly args: { readonly call: string; readonly result: Tool.Output }
    readonly reply: void
  }
  readonly fail: {
    readonly args: { readonly call: string; readonly error: string }
    readonly reply: void
  }
}

export interface ToolCallSummary<Input> {
  readonly id: string
  readonly input: Input
}

export interface ToolCall<Input> {
  readonly id: string
  readonly input: Input
  readonly awaitCancelled: () => Effect.Effect<void>
}

export interface ToolQueries<Input, TakeError> {
  calls(): Effect.Effect<ReadonlyArray<ToolCallSummary<Input>>>
  take(): Effect.Effect<ToolCall<Input>, TakeError>
  take(callId: string): Effect.Effect<ToolCall<Input>, TakeError>
}

export interface ToolHelpers<Result, Value, E = never> {
  progress(call: string, value: Value): Effect.Effect<void, E>
  succeed(call: string, result: Result): Effect.Effect<void, E>
  fail(call: string, error: string): Effect.Effect<void, E>
}

export interface StaticToolHostOptions<Name extends Tool.Name> {
  readonly handle?: Tool.HandlerFor<Name>
}

export interface DynamicToolHandleContext {
  readonly id: string
  readonly input: DynamicToolInput
  readonly progress: (update: Tool.Progress) => Effect.Effect<void>
}

export type DynamicToolHandler = (
  context: DynamicToolHandleContext,
) => Effect.Effect<Tool.Output, Tool.Failure>

export interface DynamicToolHostOptions {
  readonly handle?: DynamicToolHandler
}

export type StaticToolHost<Name extends Tool.Name> = Host<
  ToolInstance,
  StaticToolOps<Name>,
  ToolQueries<StaticToolInput<Name>, StaticToolError>,
  ToolHelpers<StaticToolResult<Name>, string | StaticToolResult<Name>, StaticToolError>,
  "auto",
  StaticToolError
> & {
  readonly kind: "tool"
  readonly lifecycle: false
  readonly open: "auto"
}

export type DynamicToolHost = Host<
  ToolInstance,
  DynamicToolOps,
  ToolQueries<DynamicToolInput, DynamicToolError>,
  ToolHelpers<Tool.Output, Tool.Progress, DynamicToolError>,
  "auto",
  DynamicToolError
> & {
  readonly kind: "tool"
  readonly lifecycle: false
  readonly open: "auto"
}

export interface ToolInstance {
  readonly hostId: string
  readonly name: string
  readonly mode: "static" | "dynamic"
}

export interface ToolHostCoordinator {
  readonly controller: ToolController.Controller
  readonly bindControls: (controls: Tool.Controls) => Effect.Effect<void>
  readonly attachDynamic: () => Effect.Effect<void, OpenCodeDriverError>
  readonly settle: () => Effect.Effect<void, OpenCodeDriverError>
}

type HostEntry = readonly [string, Host<any, any, any, any, any, any>]

interface StaticToolMetadata {
  readonly mode: "static"
  readonly name: Tool.Name
  readonly handle?: Tool.Handler<any, any>
}

interface DynamicToolMetadata {
  readonly mode: "dynamic"
  readonly spec: Tool.DynamicRegistration
  readonly name: string
  readonly handle?: DynamicToolHandler
}

type ToolMetadata = StaticToolMetadata | DynamicToolMetadata

interface ToolState {
  readonly instance: ToolInstance
  readonly recorder: StepRecorder
  readonly claimed: Map<string, unknown>
  readonly terminal: Map<string, unknown>
  readonly controlled?: Tool.ControlledCalls<any, any>
  readonly dynamic?: Tool.DynamicControls
}

const MAX_TERMINAL_CLAIMS = 256

function rememberTerminal(state: ToolState, callId: string) {
  const entry = state.claimed.get(callId)
  if (entry === undefined) return
  state.claimed.delete(callId)
  state.terminal.delete(callId)
  state.terminal.set(callId, entry)
  while (state.terminal.size > MAX_TERMINAL_CLAIMS) {
    const oldest = state.terminal.keys().next().value
    if (oldest === undefined) break
    state.terminal.delete(oldest)
  }
}

function claimCall(state: ToolState, callId: string, entry: unknown) {
  state.terminal.delete(callId)
  state.claimed.set(callId, entry)
}

const metadata = new WeakMap<object, ToolMetadata>()
const states = new WeakMap<ToolInstance, ToolState>()

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null

const isControlledCall = (value: unknown): value is Tool.ControlledCall<any, any> =>
  isObject(value) &&
  typeof value.progress === "function" &&
  typeof value.succeed === "function" &&
  typeof value.fail === "function"

const isInvocation = (value: unknown): value is Tool.Invocation =>
  isObject(value) &&
  typeof value.progress === "function" &&
  typeof value.finish === "function" &&
  typeof value.fail === "function"

const applyValue = <A, E>(
  fn: (arg: any) => Effect.Effect<A, E>,
  value: unknown,
): Effect.Effect<A, E> => fn(value)

function effectiveName(spec: Tool.DynamicRegistration): string {
  return spec.options?.namespace === undefined
    ? spec.name
    : `${spec.options.namespace.replaceAll(".", "_")}_${spec.name}`
}

function failureMessage(cause: Cause.Cause<unknown>): string {
  const found = Cause.findErrorOption(cause)
  const value = Option.isSome(found) ? found.value : Cause.squash(cause)
  if (value instanceof Tool.Failure) return value.message
  if (value instanceof Error) return value.message
  return String(value)
}

const recordBackground = <A, E>(
  recorder: StepRecorder,
  hostId: string,
  op: "progress" | "succeed" | "fail",
  args: unknown,
  apply: Effect.Effect<A, E>,
): Effect.Effect<A, E> =>
  Effect.gen(function* () {
    const handle = yield* recorder.reserve({ host: hostId, op, args })
    const exit = yield* Effect.exit(apply)
    if (Exit.isSuccess(exit)) {
      yield* recorder.complete(handle, { status: "completed" })
      return exit.value
    }
    const found = Cause.findErrorOption(exit.cause)
    yield* recorder.complete(handle, {
      status: "failed",
      error: Option.isSome(found) ? found.value : Cause.squash(exit.cause),
    })
    return yield* Effect.failCause(exit.cause)
  })

function runStaticHandle(
  hostId: string,
  call: Tool.ControlledCall<any, any>,
  handle: Tool.Handler<any, any>,
  recorder: StepRecorder,
  terminal: () => Effect.Effect<void>,
): Effect.Effect<void> {
  return Effect.gen(function* () {
    const progress = (value: unknown) =>
      recordBackground(
        recorder,
        hostId,
        "progress",
        { call: call.id, value },
        call.progress(value),
      ).pipe(
        Effect.catchCause((cause) =>
          Effect.logDebug("static tool handle progress failed", cause),
        ),
      )
    const outcome = yield* Effect.raceFirst(
      Effect.exit(
        Effect.suspend(() =>
          handle({
            id: call.id,
            input: call.input,
            index: call.index,
            progress,
          }),
        ),
      ).pipe(Effect.map((exit) => ({ kind: "handler" as const, exit }))),
      call.awaitInterrupted().pipe(
        Effect.as({ kind: "cancelled" as const }),
      ),
    )
    if (outcome.kind === "cancelled") {
      yield* terminal()
      return
    }
    const exit = outcome.exit
    if (Exit.isSuccess(exit)) {
      yield* recordBackground(
        recorder,
        hostId,
        "succeed",
        { call: call.id, result: exit.value },
        call.succeed(exit.value),
      ).pipe(
        Effect.catchCause((cause) =>
          Effect.logDebug("static tool handle succeed failed", cause),
        ),
      )
      yield* terminal()
      return
    }
    if (
      Cause.hasInterrupts(exit.cause) &&
      Option.isNone(Cause.findErrorOption(exit.cause))
    ) {
      yield* terminal()
      return
    }
    const message = failureMessage(exit.cause)
    yield* recordBackground(
      recorder,
      hostId,
      "fail",
      { call: call.id, error: message },
      call.fail(message),
    ).pipe(
      Effect.catchCause((cause) =>
        Effect.logDebug("static tool handle fail failed", cause),
      ),
    )
    yield* terminal()
  })
}

function runDynamicHandle(
  hostId: string,
  invocation: Tool.Invocation,
  handle: DynamicToolHandler,
  recorder: StepRecorder,
  terminal: () => Effect.Effect<void>,
): Effect.Effect<void> {
  return Effect.gen(function* () {
    const id = invocation.context.id
    const progress = (update: Tool.Progress) =>
      recordBackground(
        recorder,
        hostId,
        "progress",
        { call: id, value: update },
        invocation.progress(update),
      ).pipe(
        Effect.catchCause((cause) =>
          Effect.logDebug("dynamic tool handle progress failed", cause),
        ),
      )
    const outcome = yield* Effect.raceFirst(
      Effect.exit(
        Effect.suspend(() =>
          handle({ id, input: invocation.input, progress }),
        ),
      ).pipe(Effect.map((exit) => ({ kind: "handler" as const, exit }))),
      invocation.awaitCancelled().pipe(
        Effect.as({ kind: "cancelled" as const }),
      ),
    )
    if (outcome.kind === "cancelled") {
      yield* terminal()
      return
    }
    const exit = outcome.exit
    if (Exit.isSuccess(exit)) {
      yield* recordBackground(
        recorder,
        hostId,
        "succeed",
        { call: id, result: exit.value },
        invocation.finish(exit.value),
      ).pipe(
        Effect.catchCause((cause) =>
          Effect.logDebug("dynamic tool handle succeed failed", cause),
        ),
      )
      yield* terminal()
      return
    }
    if (
      Cause.hasInterrupts(exit.cause) &&
      Option.isNone(Cause.findErrorOption(exit.cause))
    ) {
      yield* terminal()
      return
    }
    const message = failureMessage(exit.cause)
    yield* recordBackground(
      recorder,
      hostId,
      "fail",
      { call: id, error: message },
      invocation.fail(message),
    ).pipe(
      Effect.catchCause((cause) =>
        Effect.logDebug("dynamic tool handle fail failed", cause),
      ),
    )
    yield* terminal()
  })
}

function startStaticHandle(
  hostId: string,
  controlled: Tool.ControlledCalls<any, any>,
  handle: Tool.Handler<any, any>,
  recorder: StepRecorder,
  state: ToolState,
  scope: Scope.Scope,
): Effect.Effect<void> {
  return Effect.gen(function* () {
    while (true) {
      const call = yield* controlled.take()
      claimCall(state, call.id, call)
      yield* Effect.forkIn(scope)(
        runStaticHandle(
          hostId,
          call,
          handle,
          recorder,
          () => Effect.sync(() => rememberTerminal(state, call.id)),
        ),
      )
    }
  }).pipe(
    Effect.catchCause((cause) =>
      Cause.hasInterrupts(cause)
        ? Effect.void
        : Effect.logDebug("static tool handle loop stopped", cause),
    ),
    Effect.forkIn(scope),
    Effect.asVoid,
  )
}

function startDynamicHandle(
  hostId: string,
  name: string,
  dynamic: Tool.DynamicControls,
  handle: DynamicToolHandler,
  recorder: StepRecorder,
  state: ToolState,
  scope: Scope.Scope,
): Effect.Effect<void> {
  return Effect.gen(function* () {
    while (true) {
      const invocation = yield* dynamic.takeFor(name)
      claimCall(state, invocation.context.id, invocation)
      yield* Effect.forkIn(scope)(
        runDynamicHandle(
          hostId,
          invocation,
          handle,
          recorder,
          () =>
            Effect.sync(() => rememberTerminal(state, invocation.context.id)),
        ),
      )
    }
  }).pipe(
    Effect.catchCause((cause) =>
      Cause.hasInterrupts(cause)
        ? Effect.void
        : Effect.logDebug("dynamic tool handle loop stopped", cause),
    ),
    Effect.forkIn(scope),
    Effect.asVoid,
  )
}

function makeQueries(
  meta: ToolMetadata,
  state: ToolState,
): Record<string, unknown> {
  if (meta.mode === "static") {
    const controlled = state.controlled
    if (controlled === undefined) return {}
    return {
      calls: () =>
        controlled.calls().pipe(
          Effect.map((rows) => rows.map((row) => ({ id: row.id, input: row.input }))),
        ),
      take: (callId?: string) =>
        Effect.gen(function* () {
          const call =
            callId === undefined
              ? yield* controlled.take()
              : yield* controlled.take(callId)
          claimCall(state, call.id, call)
          return {
            id: call.id,
            input: call.input,
            awaitCancelled: () =>
              call.awaitInterrupted().pipe(
                Effect.tap(() =>
                  Effect.sync(() => rememberTerminal(state, call.id)),
                ),
              ),
          }
        }),
    }
  }
  const dynamic = state.dynamic
  if (dynamic === undefined) return {}
  return {
    calls: () =>
      dynamic.calls(meta.name).pipe(
        Effect.map((rows) => rows.map((row) => ({ id: row.id, input: row.input }))),
      ),
    take: (callId?: string) =>
      Effect.gen(function* () {
        const invocation =
          callId === undefined
            ? yield* dynamic.takeFor(meta.name)
            : yield* dynamic.takeFor(meta.name, callId)
        const id = invocation.context.id
        claimCall(state, id, invocation)
        return {
          id,
          input: invocation.input,
          awaitCancelled: () =>
            invocation.awaitCancelled().pipe(
              Effect.tap(() =>
                Effect.sync(() => rememberTerminal(state, id)),
              ),
              Effect.asVoid,
            ),
        }
      }),
  }
}

function makeAct(meta: ToolMetadata, state: ToolState) {
  return (op: string, args: unknown): Effect.Effect<void, unknown> => {
    const instance = state.instance
    const callId =
      typeof args === "object" && args !== null && "call" in args
        ? typeof args.call === "string"
          ? args.call
          : undefined
        : undefined
    if (callId === undefined)
      return Effect.fail(
        new HostError({
          host: instance.hostId,
          reason: "unknown-op",
          message: `tool op "${op}" requires args { call: string }`,
        }),
      )
    const claimed =
      state.claimed.get(callId) ?? state.terminal.get(callId)
    if (claimed === undefined)
      return Effect.fail(
        new HostError({
          host: instance.hostId,
          reason: "not-open",
          message: `tool call "${callId}" is not claimed on host "${instance.hostId}"`,
        }),
      )
    const track = <A, E>(
      effect: Effect.Effect<A, E>,
      terminal: (error: E) => boolean,
    ): Effect.Effect<void, E> =>
      effect.pipe(
        Effect.tap(() =>
          op === "progress"
            ? Effect.void
            : Effect.sync(() => rememberTerminal(state, callId)),
        ),
        Effect.tapError((error) =>
          terminal(error)
            ? Effect.sync(() => rememberTerminal(state, callId))
            : Effect.void,
        ),
        Effect.asVoid,
      )
    if (meta.mode === "static") {
      if (!isControlledCall(claimed))
        return Effect.fail(
          new HostError({
            host: instance.hostId,
            reason: "not-open",
            message: `tool call "${callId}" is not a static tool call`,
          }),
        )
      const call = claimed
      const terminal = (error: Tool.ControlError) =>
        error.reason !== "not-controlled" && error.reason !== "already-claimed"
      switch (op) {
        case "progress":
          return track(
            call.progress(
              typeof args === "object" && args !== null && "value" in args
                ? args.value
                : undefined,
            ),
            terminal,
          )
        case "succeed":
          return track(
            call.succeed(
              typeof args === "object" && args !== null && "result" in args
                ? args.result
                : undefined,
            ),
            terminal,
          )
        case "fail": {
          const message =
            typeof args === "object" && args !== null && "error" in args
              ? args.error
              : undefined
          if (typeof message !== "string")
            return Effect.fail(
              new HostError({
                host: instance.hostId,
                reason: "unknown-op",
                message: `tool op "fail" requires args { call: string, error: string }`,
              }),
            )
          return track(call.fail(message), terminal)
        }
        default:
          return Effect.fail(
            new HostError({
              host: instance.hostId,
              reason: "unknown-op",
              message: `host "${instance.hostId}" does not support op "${op}"`,
            }),
          )
      }
    }
    if (!isInvocation(claimed))
      return Effect.fail(
        new HostError({
          host: instance.hostId,
          reason: "not-open",
          message: `tool call "${callId}" is not a dynamic tool invocation`,
        }),
      )
    const invocation = claimed
    const terminal = (error: Tool.LifecycleError) =>
      error.reason === "already-settled" ||
      error.reason === "cancelled" ||
      error.reason === "controller-closed" ||
      error.reason === "transport-interrupted"
    switch (op) {
      case "progress":
        return track(
          applyValue(
            invocation.progress,
            typeof args === "object" && args !== null && "value" in args
              ? args.value
              : undefined,
          ),
          terminal,
        )
      case "succeed":
        return track(
          applyValue(
            invocation.finish,
            typeof args === "object" && args !== null && "result" in args
              ? args.result
              : undefined,
          ),
          terminal,
        )
      case "fail": {
        const message =
          typeof args === "object" && args !== null && "error" in args
            ? args.error
            : undefined
        if (typeof message !== "string")
          return Effect.fail(
            new HostError({
              host: instance.hostId,
              reason: "unknown-op",
              message: `tool op "fail" requires args { call: string, error: string }`,
            }),
          )
        return track(invocation.fail(message), terminal)
      }
      default:
        return Effect.fail(
          new HostError({
            host: instance.hostId,
            reason: "unknown-op",
            message: `host "${instance.hostId}" does not support op "${op}"`,
          }),
        )
    }
  }
}

function startTool(
  hostId: string,
  meta: ToolMetadata,
  ctx: HostContext,
  controller: ToolController.Controller,
  getControls: () => Tool.Controls | undefined,
): Effect.Effect<ToolInstance, HostError, Scope.Scope> {
  return Effect.gen(function* () {
    const scope = yield* Scope.Scope
    const instance: ToolInstance = {
      hostId,
      name: meta.name,
      mode: meta.mode,
    }
    const claimed = new Map<string, unknown>()
    const terminal = new Map<string, unknown>()
    if (meta.mode === "static") {
      const controlled = yield* controller.controls.control(meta.name).pipe(
        Effect.mapError(
          (cause) =>
            new HostError({
              host: hostId,
              reason: "start-failed",
              message: cause.message,
            }),
        ),
      )
      const state: ToolState = {
        instance,
        recorder: ctx.recorder,
        claimed,
        terminal,
        controlled,
      }
      states.set(instance, state)
      if (meta.handle !== undefined) {
        yield* startStaticHandle(
          hostId,
          controlled,
          meta.handle,
          ctx.recorder,
          state,
          scope,
        )
      }
      return instance
    }
    const controls = getControls()
    if (controls === undefined)
      return yield* Effect.fail(
        new HostError({
          host: hostId,
          reason: "start-failed",
          message: "dynamic tool controls are not bound",
        }),
      )
    const dynamic: Tool.DynamicControls = controls
    const state: ToolState = {
      instance,
      recorder: ctx.recorder,
      claimed,
      terminal,
      dynamic,
    }
    states.set(instance, state)
    if (meta.handle !== undefined) {
      yield* startDynamicHandle(
        hostId,
        meta.name,
        dynamic,
        meta.handle,
        ctx.recorder,
        state,
        scope,
      )
    }
    return instance
  })
}

export function tool<const Name extends Tool.Name>(
  name: Name,
  options?: StaticToolHostOptions<Name>,
): StaticToolHost<Name>
export function tool(
  spec: Tool.DynamicRegistration,
  options?: DynamicToolHostOptions,
): DynamicToolHost
export function tool(
  nameOrSpec: Tool.Name | Tool.DynamicRegistration,
  options: { readonly handle?: unknown } = {},
): StaticToolHost<Tool.Name> | DynamicToolHost {
  const handle: any = Reflect.get(options, "handle")
  const meta: ToolMetadata =
    typeof nameOrSpec === "string"
      ? {
          mode: "static",
          name: nameOrSpec,
          ...(handle === undefined ? {} : { handle }),
        }
      : {
          mode: "dynamic",
          spec: nameOrSpec,
          name: effectiveName(nameOrSpec),
          ...(handle === undefined ? {} : { handle }),
        }
  const unbound = () =>
    Effect.die(new Error("tool host is not bound to a driver"))
  const host: StaticToolHost<Tool.Name> | DynamicToolHost = {
    kind: "tool",
    open: "auto",
    lifecycle: false,
    meta: { tool: meta.name },
    start: unbound,
    act: unbound,
    stop: () => Effect.void,
    queries: () => ({
      calls: () => Effect.succeed([]),
      take: unbound,
    }),
    helpers: () => ({
      progress: unbound,
      succeed: unbound,
      fail: unbound,
    }),
  }
  metadata.set(host, meta)
  return host
}

type ToolReboundOps = {
  readonly progress: {
    readonly args: { readonly call: string; readonly value: unknown }
    readonly reply: void
  }
  readonly succeed: {
    readonly args: { readonly call: string; readonly result: unknown }
    readonly reply: void
  }
  readonly fail: {
    readonly args: { readonly call: string; readonly error: string }
    readonly reply: void
  }
}

type ToolReboundHost = Host<
  ToolInstance,
  ToolReboundOps,
  Record<string, unknown>,
  ToolHelpers<unknown, unknown, unknown>,
  "auto",
  unknown
>

export interface BoundToolHosts {
  readonly entries: ReadonlyArray<HostEntry>
  readonly coordinator: ToolHostCoordinator
}

export const bindToolHosts = Effect.fn("ToolHosts.bind")(function* (
  entries: ReadonlyArray<HostEntry>,
) {
  const staticNames: Tool.Name[] = []
  const seenStatic = new Set<string>()
  const dynamicSpecs: Tool.DynamicRegistration[] = []
  const seenDynamic = new Set<string>()
  for (const [, host] of entries) {
    const meta = metadata.get(host)
    if (meta === undefined) continue
    if (meta.mode === "static") {
      if (seenStatic.has(meta.name))
        return yield* Effect.fail(
          driverError(
            "hosts",
            `tool "${meta.name}" is declared by more than one host`,
          ),
        )
      seenStatic.add(meta.name)
      staticNames.push(meta.name)
    } else {
      if (seenDynamic.has(meta.name))
        return yield* Effect.fail(
          driverError(
            "hosts",
            `dynamic tool "${meta.name}" is declared by more than one host`,
          ),
        )
      seenDynamic.add(meta.name)
      dynamicSpecs.push(meta.spec)
    }
  }
  const controller = yield* ToolController.make(staticNames)
  let controls: Tool.Controls | undefined
  let attached = false
  const coordinator: ToolHostCoordinator = {
    controller,
    bindControls: (value) =>
      Effect.sync(() => {
        controls = value
      }),
    attachDynamic: () =>
      Effect.gen(function* () {
        if (dynamicSpecs.length === 0 || attached) return
        if (controls === undefined) {
          yield* Effect.fail(
            driverError(
              "tools.attach",
              "dynamic tool controls are not bound",
            ),
          )
          return
        }
        attached = true
        yield* controls.attach({ tools: dynamicSpecs }).pipe(
          Effect.mapError((cause) => driverError("tools.attach", cause)),
        )
      }),
    settle: () =>
      Effect.gen(function* () {
        const pending = controller.pending()
        if (pending.length === 0) return
        const calls = pending
          .map((entry) => `${entry.tool}:${entry.id}`)
          .join(", ")
        yield* Effect.fail(
          driverError(
            "tools.settle",
            `${pending.length} static tool call(s) remain unsettled: ${calls}`,
          ),
        )
      }),
  }
  const getControls = () => controls
  const mapped = entries.map(([hostId, host]) => {
    const meta = metadata.get(host)
    if (meta === undefined) return [hostId, host] as HostEntry
    const rebound: ToolReboundHost = {
      kind: "tool",
      open: "auto",
      lifecycle: false,
      ...(host.meta === undefined ? {} : { meta: host.meta }),
      start: (ctx) =>
        startTool(hostId, meta, ctx, controller, getControls),
      act: (instance, op, args) => {
        const state = states.get(instance)
        if (state === undefined)
          return Effect.fail(
            new HostError({
              host: hostId,
              reason: "not-open",
              message: `host "${hostId}" is not open`,
            }),
          )
        return makeAct(meta, state)(op, args)
      },
      stop: () => Effect.void,
      queries: (instance) => {
        const state = states.get(instance)
        if (state === undefined) return {}
        return makeQueries(meta, state)
      },
      helpers: (bound) => ({
        progress: (call, value) => bound("progress", { call, value }),
        succeed: (call, result) => bound("succeed", { call, result }),
        fail: (call, error) => bound("fail", { call, error }),
      }),
    }
    return [hostId, rebound] as HostEntry
  })
  return {
    entries: mapped,
    coordinator,
  } satisfies BoundToolHosts
})
