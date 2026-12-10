/**
 * Implements the `workers` and `telemetry` groups of `KvwnApi` on top of the core services.
 *
 * Errors are mapped once, here: a Cloudflare 404 is `WorkerNotFoundError`, an auth failure is a
 * 502 `UpstreamError` with `authRequired`, Workers Logs being off is a 409
 * `ObservabilityDisabledError`, and a bad `since`/`until` is a 400 `InvalidQueryError`.
 */
import {
  Api,
  Bundle,
  type BundleWriteError,
  type CloudflareApiError,
  D1,
  type ErrorGroup,
  type InvalidDuration,
  type Invocation,
  parseSinceEffect,
  Queues,
  SourceResolver,
  type StackFrame,
  type StatusFilter,
  Telemetry,
  type TimeWindow,
  type WorkerSummary,
  Workers,
} from "@kvwn/core"
import { d1Severity, rowsPerQuery } from "@kvwn/tui/rows/d1"
import { queueSeverity } from "@kvwn/tui/rows/queues"
import { d1Data, queuesData } from "@kvwn/tui/snapshot"
import { Effect, Layer } from "effect"
import { HttpServerResponse } from "effect/http"
import { HttpApiBuilder } from "effect/http-api"

/** Response header the fleet endpoint sets when telemetry stats could not be fetched. */
export const TELEMETRY_HEADER = "x-kvwn-telemetry"

export const OBSERVABILITY_HINT =
  "Add `[observability]\\nenabled = true` to wrangler.toml and redeploy with `wrangler deploy`."

const FLEET_WINDOW_MS = 3_600_000

/** Project a core worker summary onto a Fleet row. */
export const toWorkerRow = (w: WorkerSummary): Api.WorkerRow => ({
  name: w.name,
  modifiedOn: w.modifiedOn,
  compatibilityDate: w.compatibilityDate,
  handlers: w.handlers,
  hasAssets: w.hasAssets,
  lastDeployedFrom: w.lastDeployedFrom,
})

const upstream = (e: CloudflareApiError) =>
  new Api.UpstreamError({
    status: e.status,
    message: e.message,
    endpoint: e.endpoint,
    ...(e.isAuthError ? { authRequired: true } : {}),
  })

/** Cloudflare answers 404 (code 10007) for a script that does not exist. */
const notFoundOrUpstream = (name: string) => (e: CloudflareApiError) =>
  e.status === 404 ? new Api.WorkerNotFoundError({ name }) : upstream(e)

const bundleFailed = (e: CloudflareApiError | BundleWriteError) =>
  e._tag === "CloudflareApiError"
    ? upstream(e)
    : new Api.BundleWriteFailedError({ path: e.path, message: e.message })

const invalidQuery = (e: InvalidDuration) =>
  new Api.InvalidQueryError({ input: e.input, message: e.message })

/** `"any"` means no status filter; everything else maps 1:1 onto the core filter. */
const toStatusFilter = (status: Api.StatusFilter | number | undefined): StatusFilter | undefined =>
  status === "any" ? undefined : status

// ── Frame resolution ────────────────────────────────────────────────

const toApiFrame = (f: StackFrame): Api.StackFrame => ({
  raw: f.raw,
  file: f.file,
  line: f.line,
  column: f.column,
  fn: f.fn,
  resolved: f.resolved,
})

/**
 * Resolve every exception frame across `invocations` with one `SourceResolver.resolve` call (it
 * loads the sourcemap index each time), then write the results back in order. Best effort: any
 * failure leaves the frames raw.
 */
const resolveFrames = (
  resolver: SourceResolver["Service"],
  worker: string,
  invocations: ReadonlyArray<Invocation>,
): Effect.Effect<ReadonlyArray<Api.Invocation>> =>
  Effect.gen(function* () {
    const flat: Array<StackFrame> = []
    for (const inv of invocations) for (const ex of inv.exceptions) flat.push(...ex.frames)
    let resolved: ReadonlyArray<Api.StackFrame> = flat.map(toApiFrame)
    if (flat.length > 0) {
      const result = yield* resolver
        .resolve(worker, flat)
        .pipe(Effect.orElseSucceed(() => undefined))
      if (result && result.frames.length === flat.length) {
        resolved = result.frames.map(
          (f): Api.StackFrame => ({
            ...toApiFrame(f),
            ...(f.localFile !== undefined ? { localFile: f.localFile } : {}),
            ...(f.snippet !== undefined
              ? {
                  snippet: {
                    startLine: f.snippet.startLine,
                    targetLine: f.snippet.targetLine,
                    lines: f.snippet.lines,
                  },
                }
              : {}),
          }),
        )
      }
    }
    let cursor = 0
    return invocations.map(
      (inv): Api.Invocation => ({
        ...inv,
        exceptions: inv.exceptions.map((ex) => {
          const frames = resolved.slice(cursor, cursor + ex.frames.length)
          cursor += ex.frames.length
          return { name: ex.name, message: ex.message, stack: ex.stack, frames }
        }),
      }),
    )
  })

// ── Handlers ────────────────────────────────────────────────────────

export const workersApiLayer = HttpApiBuilder.group(Api.KvwnApi, "workers", (handlers) =>
  Effect.gen(function* () {
    const workers = yield* Workers
    const telemetry = yield* Telemetry

    /** Last-hour fleet stats, or `undefined` when telemetry cannot be queried. */
    const fleetStats = Effect.suspend(() => {
      const to = Date.now()
      return telemetry.fleetStats({ from: to - FLEET_WINDOW_MS, to })
    }).pipe(
      Effect.map((stats) => ({ stats, reason: undefined })),
      Effect.catchTag("CloudflareApiError", (e) =>
        Effect.succeed({ stats: undefined, reason: e.isAuthError ? "unavailable" : "error" }),
      ),
    )

    return handlers
      .handle("list", () =>
        Effect.all({ all: workers.list, fleet: fleetStats }, { concurrency: 2 }).pipe(
          Effect.mapError(upstream),
          Effect.map(({ all, fleet }) => {
            const rows = all.map((w): Api.WorkerRow => {
              const stat = fleet.stats?.get(w.name)
              if (!stat) return toWorkerRow(w)
              return {
                ...toWorkerRow(w),
                requests1h: stat.requests,
                errors1h: stat.errors,
                errorRate: stat.requests > 0 ? stat.errors / stat.requests : 0,
              }
            })
            return fleet.reason === undefined
              ? rows
              : HttpServerResponse.jsonUnsafe(rows).pipe(
                  HttpServerResponse.setHeader(TELEMETRY_HEADER, fleet.reason),
                )
          }),
        ),
      )
      .handle("get", ({ params: { name } }) =>
        Effect.all(
          {
            settings: workers.settings(name),
            deployments: workers.deployments(name),
            versions: workers.versions(name),
          },
          { concurrency: 3 },
        ).pipe(
          Effect.map((parts): Api.WorkerDetail => ({ name, ...parts })),
          Effect.mapError(notFoundOrUpstream(name)),
        ),
      )
  }),
)

export const telemetryApiLayer = HttpApiBuilder.group(Api.KvwnApi, "telemetry", (handlers) =>
  Effect.gen(function* () {
    const workers = yield* Workers
    const telemetry = yield* Telemetry
    const bundle = yield* Bundle
    const resolver = yield* SourceResolver

    /** 404 for unknown scripts, 409 when Workers Logs is off, else the parsed window. */
    const prepare = (name: string, since: string | undefined, until: string | undefined) =>
      Effect.gen(function* () {
        const window: TimeWindow = yield* parseSinceEffect(since, until).pipe(
          Effect.mapError(invalidQuery),
        )
        const settings = yield* workers
          .settings(name)
          .pipe(Effect.mapError(notFoundOrUpstream(name)))
        if (!settings.observability.enabled) {
          return yield* new Api.ObservabilityDisabledError({
            worker: name,
            hint: OBSERVABILITY_HINT,
          })
        }
        return window
      })

    const toApiGroup = (g: ErrorGroup, sample: Api.Invocation | undefined): Api.ErrorGroup => ({
      message: g.message,
      count: g.count,
      firstSeen: g.firstSeen,
      lastSeen: g.lastSeen,
      sampleRequestIds: g.sampleRequestIds,
      timesKnown: g.timesKnown,
      ...(sample !== undefined ? { sample } : {}),
    })

    return handlers
      .handle("invocations", ({ params: { name }, query }) =>
        Effect.gen(function* () {
          const window = yield* prepare(name, query.since, query.until)
          const page = yield* telemetry
            .events({
              worker: name,
              from: window.from,
              to: window.to,
              limit: query.limit,
              status: toStatusFilter(query.status),
              path: query.path,
              requestId: query.requestId,
              search: query.search,
              cursor: query.cursor,
            })
            .pipe(Effect.mapError(upstream))
          const invocations = yield* resolveFrames(resolver, name, page.invocations)
          const out: Api.InvocationsPage = {
            invocations,
            ...(page.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {}),
            ...(page.warnings && page.warnings.length > 0 ? { warnings: page.warnings } : {}),
          }
          return out
        }),
      )
      .handle("errors", ({ params: { name }, query }) =>
        Effect.gen(function* () {
          const window = yield* prepare(name, query.since, query.until)
          const groups = yield* telemetry
            .errorGroups({ worker: name, from: window.from, to: window.to, top: query.top })
            .pipe(Effect.mapError(upstream))
          const samples = groups.flatMap((g) => (g.sample ? [g.sample] : []))
          const resolved = yield* resolveFrames(resolver, name, samples)
          const byId = new Map(resolved.map((inv) => [inv.requestId, inv]))
          return groups.map((g) =>
            toApiGroup(g, g.sample ? byId.get(g.sample.requestId) : undefined),
          )
        }),
      )
      .handle("bundle", ({ params: { name }, payload }) =>
        Effect.gen(function* () {
          const window = yield* prepare(name, payload.since, payload.until)
          const result = yield* bundle
            .build({
              worker: name,
              from: window.from,
              to: window.to,
              limit: payload.limit,
              status: toStatusFilter(payload.status),
              path: payload.path,
              requestId: payload.requestId,
              search: payload.search,
              topErrors: payload.top,
            })
            .pipe(Effect.mapError(bundleFailed))
          return result satisfies Api.BundleResult
        }),
      )
    // The SSE tail lives in server/tail.ts as a plain router route (exact SSE framing).
  }),
)

/** A degraded-statistics failure as the three states the web UI distinguishes. */
const statsState = (failure: { readonly authRequired: boolean } | undefined): Api.StatsState =>
  failure === undefined ? "ok" : failure.authRequired ? "unavailable" : "error"

/**
 * Queues and D1. The fetching is the monitor's own (`@kvwn/tui/snapshot`) and so is the severity
 * (`@kvwn/tui/rows/*`), so the web UI and the terminal agree row for row. Only pure modules are
 * imported: the package index pulls in OpenTUI, which cannot load under Node.
 */
export const resourcesApiLayer = HttpApiBuilder.group(Api.KvwnApi, "resources", (handlers) =>
  Effect.gen(function* () {
    const queues = yield* Queues
    const d1 = yield* D1
    const window = () => {
      const to = Date.now()
      return { from: to - FLEET_WINDOW_MS, to }
    }

    return handlers
      .handle("queues", () =>
        queuesData(window()).pipe(
          Effect.provideService(Queues, queues),
          Effect.mapError(upstream),
          Effect.map((data): Api.QueueList => {
            const now = Date.now()
            const rows = data.queues.map((q): Api.QueueRow => {
              const stat = data.stats?.get(q.id)
              const exact = data.backlogs?.get(q.id)
              const { severity, reason } = queueSeverity(q, stat, exact, now)
              const backlog = exact?.count ?? stat?.backlogMessages
              return {
                id: q.id,
                name: q.name,
                producers: q.producers,
                consumers: q.consumers.map((c) => c.script ?? c.type ?? "?"),
                ...(backlog !== undefined ? { backlog } : {}),
                ...(exact !== undefined ? { backlogBytes: exact.bytes } : {}),
                ...(exact?.oldestMessageMs !== undefined
                  ? { oldestMessageAt: new Date(exact.oldestMessageMs).toISOString() }
                  : {}),
                ...(stat
                  ? {
                      writes: stat.writes,
                      reads: stat.reads,
                      deletes: stat.deletes,
                      dlq: stat.dlq,
                      ...(stat.lagMs !== undefined ? { lagMs: stat.lagMs } : {}),
                      ...(stat.retries !== undefined ? { retries: stat.retries } : {}),
                    }
                  : {}),
                severity,
                ...(reason !== undefined ? { reason } : {}),
              }
            })
            return { rows, stats: statsState(data.statsFailure), windowMs: FLEET_WINDOW_MS }
          }),
        ),
      )
      .handle("d1", () =>
        d1Data(window()).pipe(
          Effect.provideService(D1, d1),
          Effect.mapError(upstream),
          Effect.map((data): Api.D1List => {
            const rows = data.databases.map((db): Api.D1Row => {
              const stat = data.stats?.get(db.id)
              const { severity, reason } = d1Severity(data.stats === undefined ? undefined : stat)
              const perQuery = rowsPerQuery(stat)
              const size = stat?.sizeBytes ?? db.fileSize
              return {
                id: db.id,
                name: db.name,
                ...(db.createdAt !== undefined ? { createdAt: db.createdAt } : {}),
                ...(stat
                  ? {
                      readQueries: stat.readQueries,
                      writeQueries: stat.writeQueries,
                      rowsRead: stat.rowsRead,
                      rowsWritten: stat.rowsWritten,
                      ...(stat.p90Ms !== undefined ? { p90Ms: stat.p90Ms } : {}),
                    }
                  : {}),
                ...(perQuery !== undefined ? { rowsPerQuery: perQuery } : {}),
                ...(size !== undefined ? { sizeBytes: size } : {}),
                severity,
                ...(reason !== undefined ? { reason } : {}),
              }
            })
            return { rows, stats: statsState(data.statsFailure), windowMs: FLEET_WINDOW_MS }
          }),
        ),
      )
  }),
)

/** Every `KvwnApi` group; `app.ts` provides this to `HttpApiBuilder.layer`. */
export const apiHandlersLayer = Layer.mergeAll(
  workersApiLayer,
  telemetryApiLayer,
  resourcesApiLayer,
)
