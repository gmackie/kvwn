/**
 * The local web UI's HTTP API, described as an Effect `HttpApi`.
 *
 * The CLI (`kvwn ui`) serves this API next to the SPA; the browser talks to it with plain
 * `fetch` against `/api/*` and imports only the `Type`s below. Groups and endpoints are exported
 * individually so later phases can add `invocations`, `errors`, `bundle`, and an SSE `tail`
 * endpoint without touching the wiring.
 */
import { Schema } from "effect"
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from "effect/http-api"

// ── Errors ──────────────────────────────────────────────────────────

/**
 * A request the UI made could not be served because Cloudflare's API failed or refused it.
 * `authRequired` is set when the credential lacks the scope (telemetry needs an API token with
 * "Workers Observability: Read"; wrangler's OAuth token does not carry it).
 */
export class UpstreamError extends Schema.TaggedError<UpstreamError>()(
  "UpstreamError",
  {
    status: Schema.Number,
    message: Schema.String,
    endpoint: Schema.String,
    authRequired: Schema.optional(Schema.Boolean),
  },
  { httpApiStatus: 502 },
) {}

/** Workers Logs is off for the script, so there is nothing to query. `hint` is the wrangler fix. */
export class ObservabilityDisabledError extends Schema.TaggedError<ObservabilityDisabledError>()(
  "ObservabilityDisabledError",
  { worker: Schema.String, hint: Schema.String },
  { httpApiStatus: 409 },
) {}

/** The bundle could not be written to disk (permissions, full disk, bad --out). */
export class BundleWriteFailedError extends Schema.TaggedError<BundleWriteFailedError>()(
  "BundleWriteFailedError",
  { path: Schema.String, message: Schema.String },
  { httpApiStatus: 500 },
) {}

/** A `since`/`until` value was neither a duration (15m, 2h, 1d) nor an ISO timestamp. */
export class InvalidQueryError extends Schema.TaggedError<InvalidQueryError>()(
  "InvalidQueryError",
  { input: Schema.String, message: Schema.String },
  { httpApiStatus: 400 },
) {}

/** The named worker does not exist in the account. */
export class WorkerNotFoundError extends Schema.TaggedError<WorkerNotFoundError>()(
  "WorkerNotFoundError",
  { name: Schema.String },
  { httpApiStatus: 404 },
) {}

// ── Domain schemas (mirror packages/core/src/cloudflare/workers.ts) ─

/** One row of the Fleet table. Metrics are filled in by Phase 5b and are optional until then. */
export const WorkerRow = Schema.Struct({
  name: Schema.String,
  modifiedOn: Schema.String,
  compatibilityDate: Schema.optional(Schema.String),
  handlers: Schema.Array(Schema.String),
  hasAssets: Schema.Boolean,
  lastDeployedFrom: Schema.optional(Schema.String),
  requests1h: Schema.optional(Schema.Number),
  errors1h: Schema.optional(Schema.Number),
  errorRate: Schema.optional(Schema.Number),
})
export type WorkerRow = typeof WorkerRow.Type

/** A binding; secrets are reduced to `{ name, type }` upstream, other bindings keep their metadata. */
export const Binding = Schema.StructWithRest(
  Schema.Struct({ name: Schema.String, type: Schema.String }),
  [Schema.Record(Schema.String, Schema.Unknown)],
)
export type Binding = typeof Binding.Type

export const ObservabilitySettings = Schema.Struct({
  enabled: Schema.Boolean,
  headSamplingRate: Schema.optional(Schema.Number),
})
export type ObservabilitySettings = typeof ObservabilitySettings.Type

export const WorkerSettings = Schema.Struct({
  compatibilityDate: Schema.optional(Schema.String),
  compatibilityFlags: Schema.Array(Schema.String),
  usageModel: Schema.optional(Schema.String),
  logpush: Schema.Boolean,
  tailConsumers: Schema.Array(Schema.String),
  bindings: Schema.Array(Binding),
  observability: ObservabilitySettings,
  placement: Schema.Record(Schema.String, Schema.Unknown),
  annotations: Schema.Record(Schema.String, Schema.Unknown),
})
export type WorkerSettings = typeof WorkerSettings.Type

export const Deployment = Schema.Struct({
  id: Schema.String,
  source: Schema.optional(Schema.String),
  strategy: Schema.optional(Schema.String),
  authorEmail: Schema.optional(Schema.String),
  triggeredBy: Schema.optional(Schema.String),
  createdOn: Schema.String,
  versions: Schema.Array(Schema.Struct({ versionId: Schema.String, percentage: Schema.Number })),
})
export type Deployment = typeof Deployment.Type

export const Version = Schema.Struct({
  id: Schema.String,
  number: Schema.Number,
  createdOn: Schema.String,
  source: Schema.optional(Schema.String),
  authorEmail: Schema.optional(Schema.String),
  hasPreview: Schema.Boolean,
  triggeredBy: Schema.optional(Schema.String),
  message: Schema.optional(Schema.String),
  tag: Schema.optional(Schema.String),
})
export type Version = typeof Version.Type

export const WorkerDetail = Schema.Struct({
  name: Schema.String,
  settings: WorkerSettings,
  deployments: Schema.Array(Deployment),
  versions: Schema.Array(Version),
})
export type WorkerDetail = typeof WorkerDetail.Type

// ── Telemetry schemas (mirror packages/core/src/model/invocation.ts) ─

export const Outcome = Schema.Literals([
  "ok",
  "exception",
  "exceededCpu",
  "exceededMemory",
  "canceled",
  "unknown",
])
export type Outcome = typeof Outcome.Type

export const TriggerType = Schema.Literals([
  "fetch",
  "scheduled",
  "queue",
  "alarm",
  "email",
  "rpc",
  "tail",
  "unknown",
])

export const Trigger = Schema.Struct({
  type: TriggerType,
  method: Schema.optional(Schema.String),
  url: Schema.optional(Schema.String),
  path: Schema.optional(Schema.String),
  cron: Schema.optional(Schema.String),
  queue: Schema.optional(Schema.String),
  rpcMethod: Schema.optional(Schema.String),
})
export type Trigger = typeof Trigger.Type

export const LogLine = Schema.Struct({
  level: Schema.String,
  timestamp: Schema.String,
  message: Schema.Array(Schema.Unknown),
})
export type LogLine = typeof LogLine.Type

/** Source lines around a resolved frame, read from the linked local checkout. */
export const Snippet = Schema.Struct({
  startLine: Schema.Number,
  targetLine: Schema.Number,
  lines: Schema.Array(Schema.String),
})
export type Snippet = typeof Snippet.Type

export const StackFrame = Schema.Struct({
  raw: Schema.String,
  file: Schema.optional(Schema.String),
  line: Schema.optional(Schema.Number),
  column: Schema.optional(Schema.Number),
  fn: Schema.optional(Schema.String),
  resolved: Schema.Boolean,
  /** Absolute path of the original file when it exists locally (resolved frames only). */
  localFile: Schema.optional(Schema.String),
  snippet: Schema.optional(Snippet),
})
export type StackFrame = typeof StackFrame.Type

export const ExceptionInfo = Schema.Struct({
  name: Schema.String,
  message: Schema.String,
  stack: Schema.optional(Schema.String),
  frames: Schema.Array(StackFrame),
})
export type ExceptionInfo = typeof ExceptionInfo.Type

export const Invocation = Schema.Struct({
  requestId: Schema.String,
  timestamp: Schema.String,
  worker: Schema.String,
  versionId: Schema.optional(Schema.String),
  trigger: Trigger,
  outcome: Outcome,
  status: Schema.optional(Schema.Number),
  colo: Schema.optional(Schema.String),
  durationMs: Schema.optional(Schema.Number),
  cpuTimeMs: Schema.optional(Schema.Number),
  wallTimeMs: Schema.optional(Schema.Number),
  logs: Schema.Array(LogLine),
  exceptions: Schema.Array(ExceptionInfo),
  source: Schema.Literals(["observability", "tail"]),
})
export type Invocation = typeof Invocation.Type

export const InvocationsPage = Schema.Struct({
  invocations: Schema.Array(Invocation),
  nextCursor: Schema.optional(Schema.String),
  /** Non-fatal problems (failed hydration, truncated pages) the UI shows above the list. */
  warnings: Schema.optional(Schema.Array(Schema.String)),
})
export type InvocationsPage = typeof InvocationsPage.Type

export const ErrorGroup = Schema.Struct({
  message: Schema.String,
  count: Schema.Number,
  firstSeen: Schema.String,
  lastSeen: Schema.String,
  sampleRequestIds: Schema.Array(Schema.String),
  sample: Schema.optional(Invocation),
  /** False when first/last seen come from a sample timestamp rather than a min/max query. */
  timesKnown: Schema.Boolean,
})
export type ErrorGroup = typeof ErrorGroup.Type

/** `any` is the UI's "no filter"; a bare number is an exact response status. */
export const StatusFilter = Schema.Literals(["any", "error", "2xx", "3xx", "4xx", "5xx"])
export type StatusFilter = typeof StatusFilter.Type

/** Shared by the invocations query string and the bundle body. */
const windowFields = {
  /** Duration (15m, 2h, 1d) or ISO timestamp; default 1h ago. */
  since: Schema.optional(Schema.String),
  /** Duration or ISO timestamp; default now. */
  until: Schema.optional(Schema.String),
}

const invocationFilterFields = {
  status: Schema.optional(Schema.Union([StatusFilter, Schema.NumberFromString])),
  path: Schema.optional(Schema.String),
  requestId: Schema.optional(Schema.String),
  search: Schema.optional(Schema.String),
  limit: Schema.optional(Schema.NumberFromString),
}

export const InvocationsQuery = Schema.Struct({
  ...windowFields,
  ...invocationFilterFields,
  cursor: Schema.optional(Schema.String),
})
export type InvocationsQuery = typeof InvocationsQuery.Type

export const ErrorsQuery = Schema.Struct({
  ...windowFields,
  top: Schema.optional(Schema.NumberFromString),
})
export type ErrorsQuery = typeof ErrorsQuery.Type

export const BundleRequest = Schema.Struct({
  ...windowFields,
  status: Schema.optional(Schema.Union([StatusFilter, Schema.Number])),
  path: Schema.optional(Schema.String),
  requestId: Schema.optional(Schema.String),
  search: Schema.optional(Schema.String),
  limit: Schema.optional(Schema.Number),
  top: Schema.optional(Schema.Number),
})
export type BundleRequest = typeof BundleRequest.Type

export const BundleResult = Schema.Struct({
  dir: Schema.String,
  readmePath: Schema.String,
  stats: Schema.Struct({
    invocations: Schema.Number,
    errorGroups: Schema.Number,
    resolvedFrames: Schema.Number,
    unresolvedFrames: Schema.Number,
    snippets: Schema.Number,
  }),
  checks: Schema.Array(Schema.String),
})
export type BundleResult = typeof BundleResult.Type

// ── Queues and D1 ───────────────────────────────────────────────────

/**
 * Severity is decided on the server, by the same rules the terminal monitor uses
 * (`@kvwn/tui/rows/*`), so the web UI and the TUI can never disagree about what is red.
 */
export const Severity = Schema.Literals(["ok", "warn", "bad", "unknown"])
export type Severity = typeof Severity.Type

/** Whether the sampled statistics could be read: `unavailable` means the credential lacks scope. */
export const StatsState = Schema.Literals(["ok", "unavailable", "error"])
export type StatsState = typeof StatsState.Type

export const QueueRow = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  producers: Schema.Array(Schema.String),
  /** Consumer scripts; empty means nothing drains the queue. */
  consumers: Schema.Array(Schema.String),
  /** Exact, point-in-time when the server could read it, otherwise the sampled mean. */
  backlog: Schema.optional(Schema.Number),
  backlogBytes: Schema.optional(Schema.Number),
  /** ISO-8601 time the oldest waiting message was written. */
  oldestMessageAt: Schema.optional(Schema.String),
  writes: Schema.optional(Schema.Number),
  reads: Schema.optional(Schema.Number),
  deletes: Schema.optional(Schema.Number),
  dlq: Schema.optional(Schema.Number),
  lagMs: Schema.optional(Schema.Number),
  retries: Schema.optional(Schema.Number),
  severity: Severity,
  reason: Schema.optional(Schema.String),
})
export type QueueRow = typeof QueueRow.Type

export const QueueList = Schema.Struct({
  rows: Schema.Array(QueueRow),
  stats: StatsState,
  /** Window the rates cover, in milliseconds. */
  windowMs: Schema.Number,
})
export type QueueList = typeof QueueList.Type

export const D1Row = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  createdAt: Schema.optional(Schema.String),
  readQueries: Schema.optional(Schema.Number),
  writeQueries: Schema.optional(Schema.Number),
  rowsRead: Schema.optional(Schema.Number),
  rowsWritten: Schema.optional(Schema.Number),
  /** Rows scanned per query: the signature of a missing index, and the main driver of cost. */
  rowsPerQuery: Schema.optional(Schema.Number),
  p90Ms: Schema.optional(Schema.Number),
  sizeBytes: Schema.optional(Schema.Number),
  severity: Severity,
  reason: Schema.optional(Schema.String),
})
export type D1Row = typeof D1Row.Type

export const D1List = Schema.Struct({
  rows: Schema.Array(D1Row),
  stats: StatsState,
  windowMs: Schema.Number,
})
export type D1List = typeof D1List.Type

// ── Endpoints ───────────────────────────────────────────────────────

export const listWorkers = HttpApiEndpoint.get("list", "/api/workers", {
  success: Schema.Array(WorkerRow),
  error: UpstreamError,
})

export const getWorker = HttpApiEndpoint.get("get", "/api/workers/:name", {
  params: { name: Schema.String },
  success: WorkerDetail,
  error: [WorkerNotFoundError, UpstreamError],
})

/** Fleet + per-worker configuration. */
export const workersGroup = HttpApiGroup.make("workers").add(listWorkers, getWorker)

const telemetryErrors = [
  WorkerNotFoundError,
  ObservabilityDisabledError,
  InvalidQueryError,
  UpstreamError,
] as const

export const listInvocations = HttpApiEndpoint.get(
  "invocations",
  "/api/workers/:name/invocations",
  {
    params: { name: Schema.String },
    query: InvocationsQuery,
    success: InvocationsPage,
    error: telemetryErrors,
  },
)

export const listErrors = HttpApiEndpoint.get("errors", "/api/workers/:name/errors", {
  params: { name: Schema.String },
  query: ErrorsQuery,
  success: Schema.Array(ErrorGroup),
  error: telemetryErrors,
})

export const createBundle = HttpApiEndpoint.post("bundle", "/api/workers/:name/bundle", {
  params: { name: Schema.String },
  payload: BundleRequest,
  success: BundleResult,
  error: [...telemetryErrors, BundleWriteFailedError],
})

// `GET /api/workers/:name/tail` (SSE) is intentionally NOT part of this HttpApi: it is a plain
// router route in packages/cli/src/server/tail.ts so the response is exact SSE framing. The web
// client consumes it with EventSource (apps/web/src/lib/live.ts).

/** Historical telemetry + bundles for one worker. */
export const telemetryGroup = HttpApiGroup.make("telemetry").add(
  listInvocations,
  listErrors,
  createBundle,
)

export const listQueues = HttpApiEndpoint.get("queues", "/api/queues", {
  success: QueueList,
  error: UpstreamError,
})

export const listD1 = HttpApiEndpoint.get("d1", "/api/d1", {
  success: D1List,
  error: UpstreamError,
})

/** The storage and messaging a worker leans on. */
export const resourcesGroup = HttpApiGroup.make("resources").add(listQueues, listD1)

export const KvwnApi = HttpApi.make("kvwn")
  .add(workersGroup)
  .add(telemetryGroup)
  .add(resourcesGroup)
export type KvwnApi = typeof KvwnApi
