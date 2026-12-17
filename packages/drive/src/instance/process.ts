import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as FileSystem from "effect/FileSystem"
import * as Fiber from "effect/Fiber"
import * as Option from "effect/Option"
import type * as Scope from "effect/Scope"
import * as Scope_ from "effect/Scope"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import { ChildProcess, ChildProcessSpawner } from "effect/process"

export class ProcessError extends Schema.TaggedError<ProcessError>()(
  "ProcessError",
  {
    operation: Schema.String,
    command: Schema.Array(Schema.String),
    message: Schema.String,
  },
) {}

export interface SpawnOptions {
  readonly cwd?: string
  readonly env?: Readonly<Record<string, string>>
  readonly extendEnv?: boolean
  readonly stdin?: "inherit" | "ignore"
  readonly stdout?: "inherit" | "ignore" | { readonly path: string }
  readonly stderr?: "inherit" | "ignore" | { readonly path: string }
  /** How long termination waits after SIGTERM before escalating to SIGKILL. Defaults to 1 second for spawn and 10 seconds for run. */
  readonly terminateGraceMs?: number
}

export interface Running {
  readonly pid: number
  readonly exitCode: Effect.Effect<number, ProcessError>
  readonly isRunning: Effect.Effect<boolean, ProcessError>
  /** Last 4000 characters of this process's stderr log, when it writes to a file. */
  readonly stderrTail: Effect.Effect<string>
  readonly terminate: Effect.Effect<void, ProcessError>
}

export interface Output {
  readonly status: number
  readonly stdout: string
  readonly stderr: string
}

type RunOutputMode = "capture" | "inherit" | "ignore"

export interface RunOptions extends Omit<
  SpawnOptions,
  "stdout" | "stderr"
> {
  readonly stdout?: RunOutputMode
  readonly stderr?: RunOutputMode
  readonly stdoutLimit?: number
  readonly stderrLimit?: number
}

export const spawn = Effect.fn("Process.spawn")(function* (
  command: ReadonlyArray<string>,
  options: SpawnOptions = {},
) {
  const executable = command[0]
  if (executable === undefined)
    return yield* Effect.fail(processError("spawn", command, "cannot spawn an empty command"))

  const parentScope = yield* Scope_.Scope
  const processScope = yield* Scope_.fork(parentScope)
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const fileSystem = yield* FileSystem.FileSystem
  const handle = yield* spawner.spawn(
    ChildProcess.make(executable, command.slice(1), {
      cwd: options.cwd,
      env: options.env,
      extendEnv: options.extendEnv ?? false,
      stdin: options.stdin ?? "ignore",
      stdout: outputMode(options.stdout),
      stderr: outputMode(options.stderr),
      killSignal: "SIGTERM",
      forceKillAfter: options.terminateGraceMs ?? 1_000,
    }),
  ).pipe(
    Scope_.provide(processScope),
    Effect.mapError((cause) => processError("spawn", command, cause)),
    Effect.onError(() => Scope_.close(processScope, Exit.void)),
  )

  const drains: Array<Fiber.Fiber<void, ProcessError>> = []
  if (typeof options.stdout === "object")
    drains.push(
      yield* Stream.run(handle.stdout, fileSystem.sink(options.stdout.path)).pipe(
        Effect.mapError((cause) => processError("stdout", command, cause)),
        Effect.forkIn(processScope),
      ),
    )
  if (typeof options.stderr === "object")
    drains.push(
      yield* Stream.run(handle.stderr, fileSystem.sink(options.stderr.path)).pipe(
        Effect.mapError((cause) => processError("stderr", command, cause)),
        Effect.forkIn(processScope),
      ),
    )

  const exitCode = handle.exitCode.pipe(
    Effect.map(Number),
    Effect.catch(() => Effect.succeed(1)),
    Effect.tap(() =>
      Effect.forEach(drains, Fiber.join, {
        concurrency: "unbounded",
        discard: true,
      }),
    ),
  )
  const terminate = Effect.uninterruptible(
    Effect.gen(function* () {
      const running = yield* handle.isRunning.pipe(
        Effect.mapError((cause) => processError("status", command, cause)),
      )
      if (!running) {
        yield* Scope_.close(processScope, Exit.void)
        return undefined
      }
      const graceful = yield* handle.kill({ killSignal: "SIGTERM" }).pipe(
        Effect.timeoutOption(options.terminateGraceMs ?? 1_000),
        Effect.mapError((cause) => processError("terminate", command, cause)),
      )
      if (Option.isNone(graceful))
        yield* handle.kill({ killSignal: "SIGKILL" }).pipe(
          Effect.mapError((cause) => processError("kill", command, cause)),
        )
      yield* exitCode
      yield* Scope_.close(processScope, Exit.void)
      return undefined
    }),
  )
  yield* Effect.addFinalizer(() => terminate.pipe(Effect.ignore))
  yield* Effect.exit(exitCode).pipe(
    Effect.andThen(Scope_.close(processScope, Exit.void)),
    Effect.forkIn(parentScope),
  )

  const stderrPath =
    typeof options.stderr === "object" ? options.stderr.path : undefined
  return {
    pid: Number(handle.pid),
    exitCode,
    isRunning: handle.isRunning.pipe(
      Effect.mapError((cause) => processError("status", command, cause)),
    ),
    stderrTail: stderrPath === undefined
      ? Effect.succeed("")
      : Effect.tryPromise({
          try: () => Bun.file(stderrPath).text(),
          catch: (cause) => cause,
        }).pipe(
          Effect.map((text) => text.slice(-4_000)),
          Effect.catch(() => Effect.succeed("")),
        ),
    terminate,
  } satisfies Running
})

export const run = Effect.fn("Process.run")(function* (
  command: ReadonlyArray<string>,
  options: RunOptions = {},
) {
  const executable = command[0]
  if (executable === undefined)
    return yield* Effect.fail(processError("run", command, "cannot run an empty command"))
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(
        ChildProcess.make(executable, command.slice(1), {
          cwd: options.cwd,
          env: options.env,
          extendEnv: options.extendEnv ?? false,
          stdin: options.stdin ?? "ignore",
          stdout: captureMode(options.stdout),
          stderr: captureMode(options.stderr),
          killSignal: "SIGTERM",
          forceKillAfter: options.terminateGraceMs ?? 10_000,
        }),
      ).pipe(Effect.mapError((cause) => processError("spawn", command, cause)))
      const stdout = yield* collectOutput(
        handle.stdout,
        options.stdout,
        options.stdoutLimit,
      ).pipe(
        Effect.mapError((cause) => processError("stdout", command, cause)),
        Effect.forkChild,
      )
      const stderr = yield* collectOutput(
        handle.stderr,
        options.stderr,
        options.stderrLimit,
      ).pipe(
        Effect.mapError((cause) => processError("stderr", command, cause)),
        Effect.forkChild,
      )
      const status = yield* handle.exitCode.pipe(
        Effect.map(Number),
        Effect.mapError((cause) => processError("wait", command, cause)),
      )
      return {
        status,
        stdout: yield* Fiber.join(stdout),
        stderr: yield* Fiber.join(stderr),
      } satisfies Output
    }),
  )
})

function outputMode(output: SpawnOptions["stdout"] | SpawnOptions["stderr"]) {
  return typeof output === "object" ? "pipe" : output ?? "ignore"
}

function captureMode(output: RunOutputMode | undefined) {
  return output === undefined || output === "capture" ? "pipe" : output
}

function collectOutput(
  stream: Stream.Stream<Uint8Array, unknown>,
  mode: RunOutputMode | undefined,
  limit: number | undefined,
) {
  if (mode === "inherit" || mode === "ignore") return Effect.succeed("")
  if (limit === undefined)
    return stream.pipe(
      Stream.decodeText(),
      Stream.mkString,
    )
  return Effect.gen(function* () {
    let output = ""
    yield* stream.pipe(
      Stream.decodeText(),
      Stream.runForEach((chunk) =>
        Effect.sync(() => {
          output = `${output}${chunk}`.slice(-limit)
        }),
      ),
    )
    return output
  })
}

function processError(
  operation: string,
  command: ReadonlyArray<string>,
  cause: unknown,
) {
  return new ProcessError({
    operation,
    command: [...command],
    message: cause instanceof Error ? cause.message : String(cause),
  })
}

export function isProcessAlive(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

export type Requirements =
  | Scope.Scope
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem

export * as Process from "./process.js"
