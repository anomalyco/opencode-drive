import * as Schema from "effect/Schema"

/** Any JSON-compatible value as stored in replay metadata, arguments and model state. */
export const Json = Schema.Json
export type Json = Schema.Json

/** A host's rendering surface: terminal frames or raster images. */
export const Surface = Schema.Literals(["terminal", "image"])
export type Surface = Schema.Schema.Type<typeof Surface>

/** A host that acts or is acted on during a replay. */
export const Host = Schema.Struct({
  id: Schema.String,
  kind: Schema.String,
  process: Schema.optionalKey(Schema.String),
  surface: Schema.optionalKey(Surface),
  key: Schema.optionalKey(Schema.Boolean),
  meta: Schema.optionalKey(Json),
})
export interface Host extends Schema.Schema.Type<typeof Host> {}

/** Where a replay came from. Tear-specific provenance lives in `extra`. */
export const Source = Schema.Struct({
  tool: Schema.String,
  version: Schema.String,
  script: Schema.optionalKey(Schema.String),
  test: Schema.optionalKey(Schema.String),
  seed: Schema.optionalKey(Schema.String),
  token: Schema.optionalKey(Schema.String),
  schedule: Schema.optionalKey(Schema.String),
  bug: Schema.optionalKey(Schema.String),
  extra: Schema.optionalKey(Json),
})
export interface Source extends Schema.Schema.Type<typeof Source> {}

/** An action on one host. `args` is the complete payload written by the producer. */
export const Action = Schema.Struct({
  host: Schema.String,
  op: Schema.String,
  args: Schema.optionalKey(Json),
})
export interface Action extends Schema.Schema.Type<typeof Action> {}

/** Two or more concurrent actions, stored flat. */
export const Round = Schema.Struct({
  round: Schema.TupleWithRest(Schema.Tuple([Action, Action]), [Action]),
})
export interface Round extends Schema.Schema.Type<typeof Round> {}

export const StepAction = Schema.Union([Action, Round])
export type StepAction = Schema.Schema.Type<typeof StepAction>

/** An extra frame series observed for the same host. */
export const ObservationMore = Schema.Struct({
  series: Schema.String,
  screenshot: Schema.String,
})
export interface ObservationMore extends Schema.Schema.Type<typeof ObservationMore> {}

/** What a host looked like after a step (or at boot). */
export const Observation = Schema.Struct({
  screenshot: Schema.optionalKey(Schema.String),
  frame: Schema.optionalKey(Schema.String),
  more: Schema.optionalKey(Schema.Array(ObservationMore)),
  screenHash: Schema.optionalKey(Schema.String),
  stateHash: Schema.optionalKey(Schema.String),
  snapshot: Schema.optionalKey(Json),
  /** Offset into this host's video where the observation was captured. */
  videoAtMs: Schema.optionalKey(Schema.Number),
  settled: Schema.optionalKey(Schema.Boolean),
})
export interface Observation extends Schema.Schema.Type<typeof Observation> {}

/** An event emitted by a host during a step. */
export const Event = Schema.Struct({
  host: Schema.String,
  name: Schema.String,
  tNs: Schema.optionalKey(Schema.String),
  data: Schema.optionalKey(Json),
})
export interface Event extends Schema.Schema.Type<typeof Event> {}

/** Observations and state before the first step. */
export const Boot = Schema.Struct({
  observe: Schema.Record(Schema.String, Observation),
  state: Schema.optionalKey(Json),
  events: Schema.optionalKey(Schema.Array(Event)),
  meta: Schema.optionalKey(Json),
})
export interface Boot extends Schema.Schema.Type<typeof Boot> {}

/** One recorded action and every observed host's state afterwards. */
export const Step = Schema.Struct({
  action: StepAction,
  label: Schema.optionalKey(Schema.String),
  observe: Schema.Record(Schema.String, Observation),
  reply: Schema.optionalKey(Json),
  state: Schema.optionalKey(Json),
  events: Schema.optionalKey(Schema.Array(Event)),
  failures: Schema.optionalKey(Schema.Array(Json)),
  tStartNs: Schema.optionalKey(Schema.String),
  tEndNs: Schema.optionalKey(Schema.String),
  meta: Schema.optionalKey(Json),
})
export interface Step extends Schema.Schema.Type<typeof Step> {}

/** How a replay ended. */
export const Outcome = Schema.Struct({
  status: Schema.Literals(["pass", "fail"]),
  failure: Schema.optionalKey(Json),
  failedStep: Schema.optionalKey(Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0))),
})
export interface Outcome extends Schema.Schema.Type<typeof Outcome> {}

/** Color as [r, g, b, a] channel values, as stored in terminal spans. */
export const TerminalColor = Schema.Tuple([
  Schema.Number,
  Schema.Number,
  Schema.Number,
  Schema.Number,
])
export type TerminalColor = Schema.Schema.Type<typeof TerminalColor>

/** One styled span of terminal cells in a stored frame. */
export const TerminalSpan = Schema.Struct({
  text: Schema.String,
  fg: TerminalColor,
  bg: TerminalColor,
  attributes: Schema.Number,
  width: Schema.Number,
})
export interface TerminalSpan extends Schema.Schema.Type<typeof TerminalSpan> {}

/** One terminal row of styled spans. */
export const TerminalLine = Schema.Struct({
  spans: Schema.Array(TerminalSpan),
})
export interface TerminalLine extends Schema.Schema.Type<typeof TerminalLine> {}

/** An image drawn over terminal cells in a stored frame. */
export const TerminalImage = Schema.Struct({
  x: Schema.Number,
  y: Schema.Number,
  width: Schema.Number,
  height: Schema.Number,
  pixelWidth: Schema.Number,
  pixelHeight: Schema.Number,
  rgba: Schema.String.check(Schema.isBase64()),
})
export interface TerminalImage extends Schema.Schema.Type<typeof TerminalImage> {}

/** The self-contained `opencode-terminal-frame-v1` document stored under `frames/`. */
export const TerminalFrame = Schema.Struct({
  format: Schema.Literal("opencode-terminal-frame-v1"),
  cols: Schema.Number,
  rows: Schema.Number,
  cursor: Schema.Tuple([Schema.Number, Schema.Number]),
  lines: Schema.Array(TerminalLine),
  images: Schema.optionalKey(Schema.Array(TerminalImage)),
})
export interface TerminalFrame extends Schema.Schema.Type<typeof TerminalFrame> {}

export const decodeTerminalFrameSync = Schema.decodeUnknownSync(TerminalFrame)
export const encodeTerminalFrameSync = Schema.encodeSync(TerminalFrame)

/** Failure writing, finalizing or reading replay storage. */
export class ReplayStoreError extends Schema.TaggedError<ReplayStoreError>()(
  "ReplayStoreError",
  {
    operation: Schema.String,
    message: Schema.String,
  },
) {}

/** One video bundled inside the replay archive under `videos/<name>.mp4`. */
export const Video = Schema.Struct({
  host: Schema.optionalKey(Schema.String),
  path: Schema.String,
  mime: Schema.optionalKey(Schema.String),
  tStartNs: Schema.optionalKey(Schema.String),
  durationMs: Schema.optionalKey(Schema.Number),
  meta: Schema.optionalKey(Json),
})
export interface Video extends Schema.Schema.Type<typeof Video> {}

/** The self-contained replay-v1 document stored as `replay.json`. */
export const Replay = Schema.Struct({
  format: Schema.Literal("replay-v1"),
  id: Schema.String,
  source: Source,
  hosts: Schema.Array(Host),
  boot: Boot,
  steps: Schema.Array(Step),
  videos: Schema.optionalKey(Schema.Array(Video)),
  outcome: Outcome,
})
export interface Replay extends Schema.Schema.Type<typeof Replay> {}

export const decodeReplay = Schema.decodeUnknownEffect(Replay)
export const encodeReplay = Schema.encodeEffect(Replay)
export const decodeReplaySync = Schema.decodeUnknownSync(Replay)
export const encodeReplaySync = Schema.encodeSync(Replay)
