import { Context, Effect, Layer, Schema } from "effect"
import { CloudflareApiError } from "../errors.ts"
import {
  type ExceptionInfo,
  exceptionFrom,
  type Invocation,
  type LogLine,
  normalizeOutcome,
  parseStackFrames,
  triggerFromEvent,
} from "../model/invocation.ts"
import { CloudflareApi } from "./api.ts"

export { triggerFromEvent }

// ── Query request shape (what we send) ──────────────────────────────

export const TELEMETRY_QUERY_PATH = "/workers/observability/telemetry/query"
export const TELEMETRY_DATASET = "cloudflare-workers"
/** Hard cap imposed by the API on rows per page. */
export const TELEMETRY_MAX_LIMIT = 2000

/** Well-known telemetry keys; confirm with `/telemetry/keys` when re-recording fixtures. */
export const KEYS = {
  service: "$metadata.service",
  requestId: "$metadata.requestId",
  type: "$metadata.type",
  level: "$metadata.level",
  error: "$metadata.error",
  message: "$metadata.message",
  outcome: "$workers.outcome",
  requestUrl: "$workers.event.request.url",
  responseStatus: "$workers.event.response.status",
  wallTimeMs: "$workers.wallTimeMs",
  timestamp: "timestamp",
} as const

export type FilterOperation =
  | "eq"
  | "neq"
  | "gt"
  | "gte"
  | "lt"
  | "lte"
  | "includes"
  | "not_includes"
  | "starts_with"
  | "ends_with"
  | "regex"
  | "exists"
  | "is_null"
  | "in"
  | "not_in"

export interface TelemetryFilter {
  /** Discriminator the API requires on group members; harmless on top-level filters. */
  readonly kind?: "filter"
  readonly key: string
  readonly operation: FilterOperation
  readonly type: "string" | "number" | "boolean"
  readonly value?: string | number | boolean | ReadonlyArray<string> | undefined
}

export interface TelemetryFilterGroup {
  /** Required: a group without it is rejected with HTTP 400. */
  readonly kind: "group"
  readonly filterCombination: "and" | "or"
  readonly filters: ReadonlyArray<TelemetryFilter>
}

export interface TelemetryCalculation {
  readonly operator: string
  /** Stable name used to select this calculation in the response (never rely on order). */
  readonly alias: string
  readonly key?: string | undefined
  readonly keyType?: "string" | "number" | "boolean" | undefined
}

export interface TelemetryQuery {
  readonly queryId: string
  readonly timeframe: { readonly from: number; readonly to: number }
  readonly view: "events" | "invocations" | "calculations"
  readonly limit?: number | undefined
  readonly offset?: string | undefined
  readonly parameters: {
    readonly datasets: ReadonlyArray<string>
    readonly filters?: ReadonlyArray<TelemetryFilter | TelemetryFilterGroup> | undefined
    readonly filterCombination?: "and" | "or" | undefined
    readonly calculations?: ReadonlyArray<TelemetryCalculation> | undefined
    readonly groupBys?: ReadonlyArray<{ type: "string" | "number"; value: string }> | undefined
    readonly needle?: { value: string; isRegex: boolean; matchCase: boolean } | undefined
    readonly orderBy?: { value: string; order: "asc" | "desc" } | undefined
  }
}

// ── Wire schemas (what comes back) ──────────────────────────────────

const Str = Schema.optional(Schema.NullOr(Schema.String))
const Num = Schema.optional(Schema.NullOr(Schema.Number))

const MetadataWire = Schema.Struct({
  id: Str,
  requestId: Str,
  service: Str,
  type: Str,
  level: Str,
  message: Str,
  error: Str,
  url: Str,
  statusCode: Num,
  duration: Num,
  trigger: Str,
  region: Str,
  stack: Str,
})

const WorkersWire = Schema.Struct({
  scriptName: Str,
  eventType: Str,
  requestId: Str,
  outcome: Str,
  wallTimeMs: Num,
  cpuTimeMs: Num,
  event: Schema.optional(Schema.Unknown),
  scriptVersion: Schema.optional(Schema.NullOr(Schema.Struct({ id: Str }))),
  entrypoint: Str,
})

const EventRowWire = Schema.Struct({
  dataset: Schema.optional(Schema.String),
  timestamp: Schema.Number,
  source: Schema.optional(Schema.Unknown),
  $metadata: MetadataWire,
  $workers: Schema.optional(Schema.NullOr(WorkersWire)),
})
export type EventRow = typeof EventRowWire.Type

const EventsResultWire = Schema.Struct({
  events: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        events: Schema.optional(Schema.NullOr(Schema.Array(EventRowWire))),
        count: Num,
        cursor: Str,
      }),
    ),
  ),
  cursor: Str,
})

const AggregateWire = Schema.Struct({
  value: Num,
  count: Num,
  groups: Schema.optional(
    Schema.NullOr(Schema.Array(Schema.Struct({ key: Schema.String, value: Schema.Unknown }))),
  ),
})

const CalculationsResultWire = Schema.Struct({
  calculations: Schema.optional(
    Schema.NullOr(
      Schema.Array(
        Schema.Struct({
          alias: Str,
          calculation: Str,
          aggregates: Schema.optional(Schema.NullOr(Schema.Array(AggregateWire))),
        }),
      ),
    ),
  ),
})
type CalculationsResult = typeof CalculationsResultWire.Type

// ── Domain model ────────────────────────────────────────────────────

/**
 * `"error"` = outcome != ok OR status >= 500; `"2xx"`.. `"5xx"` = a response status class;
 * a number = exact response status.
 */
export type StatusFilter = "error" | "2xx" | "3xx" | "4xx" | "5xx" | number

const STATUS_CLASS_RE = /^([1-5])xx$/

export interface EventsParams {
  readonly worker: string
  readonly from: number
  readonly to: number
  /** Max invocations to return (default 50). */
  readonly limit?: number | undefined
  readonly status?: StatusFilter | undefined
  /** Path filter; a trailing `*` matches any prefix. */
  readonly path?: string | undefined
  readonly requestId?: string | undefined
  /** Full-text needle across log messages. */
  readonly search?: string | undefined
  /** Continue from a previous `nextCursor`. */
  readonly cursor?: string | undefined
}

export interface EventsPage {
  readonly invocations: ReadonlyArray<Invocation>
  readonly nextCursor?: string | undefined
  /** Non-fatal problems (failed hydration, truncated pages). Surface these to the user. */
  readonly warnings?: ReadonlyArray<string> | undefined
}

export interface ErrorGroup {
  readonly message: string
  readonly count: number
  /** ISO-8601 */
  readonly firstSeen: string
  /** ISO-8601 */
  readonly lastSeen: string
  readonly sampleRequestIds: ReadonlyArray<string>
  readonly sample?: Invocation | undefined
  /** False when first/last seen come from a sample timestamp rather than a min/max query. */
  readonly timesKnown: boolean
}

export interface FleetStat {
  readonly requests: number
  readonly errors: number
  readonly p99Ms?: number | undefined
}

export interface TelemetryShape {
  readonly events: (params: EventsParams) => Effect.Effect<EventsPage, CloudflareApiError>
  readonly errorGroups: (params: {
    readonly worker: string
    readonly from: number
    readonly to: number
    readonly top?: number | undefined
  }) => Effect.Effect<ReadonlyArray<ErrorGroup>, CloudflareApiError>
  readonly fleetStats: (params: {
    readonly from: number
    readonly to: number
  }) => Effect.Effect<ReadonlyMap<string, FleetStat>, CloudflareApiError>
}

export class Telemetry extends Context.Service<Telemetry, TelemetryShape>()("kvwn/Telemetry") {}

// ── Row → Invocation assembly (pure, exported for tests and for tail parity) ──

const iso = (ms: number) => new Date(ms).toISOString()
const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v)
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined)
const num = (v: unknown): number | undefined => (typeof v === "number" ? v : undefined)
const nn = <T>(v: T | null | undefined): T | undefined => (v === null ? undefined : v)

const coloFromEvent = (event: unknown): string | undefined => {
  if (!isRecord(event) || !isRecord(event.request) || !isRecord(event.request.cf)) return undefined
  return str(event.request.cf.colo)
}

/** console.log arguments as the API stores them in `source`. */
const messageFromSource = (
  source: unknown,
  fallback: string | undefined,
): ReadonlyArray<unknown> => {
  if (Array.isArray(source)) return source
  if (typeof source === "string") return [source]
  if (isRecord(source)) {
    if (Array.isArray(source.message)) return source.message
    if (typeof source.message === "string") return [source.message]
    return [source]
  }
  return fallback === undefined ? [] : [fallback]
}

/**
 * The API splits a failure across two rows: the invocation summary, whose `$metadata.error` is
 * the *request line*, and the log row, whose `$metadata.error` is the message while the name and
 * stack live under `source.exception`. Only the log row reaches here (summaries are skipped), but
 * the name still has to come from `source.exception` — `$metadata.error` carries no name, so
 * reading it alone reports every failure as a plain `Error`. Verified live 2026-09-10.
 */
const exceptionFromErrorRow = (row: EventRow, error: string): ExceptionInfo => {
  const src = row.source
  const exception = isRecord(src) && isRecord(src.exception) ? src.exception : undefined
  const name = exception && typeof exception.name === "string" ? exception.name : undefined
  const stack = stackFromRow(row)
  if (!name) return exceptionFrom(error, stack)
  const message = error.startsWith(`${name}: `) ? error.slice(name.length + 2) : error
  return { name, message, stack, frames: stack ? parseStackFrames(stack) : [] }
}

const stackFromRow = (row: EventRow): string | undefined => {
  const meta = row.$metadata
  if (typeof meta.stack === "string" && meta.stack.length > 0) return meta.stack
  const src = row.source
  if (typeof src === "string" && src.includes("\n    at ")) return src
  if (isRecord(src)) {
    if (typeof src.stack === "string") return src.stack
    if (isRecord(src.exception) && typeof src.exception.stack === "string")
      return src.exception.stack
  }
  return undefined
}

/**
 * `$metadata.type` of an invocation-summary row. Everything else in a request's group is a log
 * line: the API emits those as `cf-worker` (they carry `$workers` too, but no `outcome`).
 */
export const EVENT_ROW_TYPE = "cf-worker-event"

const isEventRow = (row: EventRow) => row.$metadata.type === EVENT_ROW_TYPE

const summarize = (
  row: EventRow,
  worker: string,
  requestId: string,
): Omit<Invocation, "logs" | "exceptions"> => {
  const w = nn(row.$workers)
  const event = w?.event
  const trigger = triggerFromEvent(nn(w?.eventType), event)
  const wall = nn(w?.wallTimeMs)
  return {
    requestId,
    timestamp: iso(row.timestamp),
    worker: nn(w?.scriptName) ?? nn(row.$metadata.service) ?? worker,
    versionId: nn(nn(w?.scriptVersion)?.id),
    trigger,
    outcome: normalizeOutcome(nn(w?.outcome)),
    status:
      (isRecord(event) && isRecord(event.response) ? num(event.response.status) : undefined) ??
      nn(row.$metadata.statusCode),
    colo: coloFromEvent(event),
    durationMs: nn(row.$metadata.duration) ?? wall,
    cpuTimeMs: nn(w?.cpuTimeMs),
    wallTimeMs: wall,
    source: "observability",
  }
}

/** Group raw rows by requestId into Invocations, newest first. */
export const assembleInvocations = (
  rows: ReadonlyArray<EventRow>,
  worker: string,
): ReadonlyArray<Invocation> => {
  const groups = new Map<string, Array<EventRow>>()
  for (const row of rows) {
    const id = nn(row.$metadata.requestId) ?? nn(row.$metadata.id) ?? `row-${row.timestamp}`
    const list = groups.get(id)
    if (list) list.push(row)
    else groups.set(id, [row])
  }
  const out: Array<Invocation> = []
  for (const [requestId, group] of groups) {
    const sorted = [...group].sort((a, b) => a.timestamp - b.timestamp)
    const eventRow = sorted.find(isEventRow) ?? sorted.find((r) => nn(r.$workers)?.outcome)
    const logs: Array<LogLine> = []
    const exceptions: Array<ExceptionInfo> = []
    for (const row of sorted) {
      if (isEventRow(row)) continue
      const meta = row.$metadata
      const level = nn(meta.level) ?? "log"
      const error = nn(meta.error)
      if (level === "error" && error) {
        exceptions.push(exceptionFromErrorRow(row, error))
        continue
      }
      logs.push({
        level,
        timestamp: iso(row.timestamp),
        message: messageFromSource(row.source, nn(meta.message)),
      })
    }
    const summary = eventRow
      ? summarize(eventRow, worker, requestId)
      : {
          requestId,
          timestamp: iso(sorted[0]!.timestamp),
          worker: nn(sorted[0]!.$metadata.service) ?? worker,
          trigger: { type: "unknown" as const },
          outcome: "unknown" as const,
          source: "observability" as const,
        }
    out.push({ ...summary, logs, exceptions })
  }
  return out.sort((a, b) => b.timestamp.localeCompare(a.timestamp))
}

// ── Query builders ──────────────────────────────────────────────────

const f = (
  key: string,
  operation: FilterOperation,
  type: TelemetryFilter["type"],
  value?: TelemetryFilter["value"],
): TelemetryFilter =>
  value === undefined
    ? { kind: "filter", key, operation, type }
    : { kind: "filter", key, operation, type, value }

/**
 * `$metadata.requestId in [...]` is rejected with HTTP 400; an OR group of `eq` is the
 * shape the API accepts. Verified live 2026-09-10.
 */
export const requestIdFilter = (ids: ReadonlyArray<string>): TelemetryFilterGroup => ({
  kind: "group",
  filterCombination: "or",
  filters: ids.map((id) => f(KEYS.requestId, "eq", "string", id)),
})

const serviceFilter = (worker: string) => f(KEYS.service, "eq", "string", worker)

export const eventFilters = (
  params: EventsParams,
): ReadonlyArray<TelemetryFilter | TelemetryFilterGroup> => {
  const filters: Array<TelemetryFilter | TelemetryFilterGroup> = [serviceFilter(params.worker)]
  if (params.status === "error") {
    // A group without `kind` is rejected with HTTP 400. Verified live 2026-09-10.
    filters.push({
      kind: "group",
      filterCombination: "or",
      filters: [
        f(KEYS.outcome, "neq", "string", "ok"),
        f(KEYS.responseStatus, "gte", "number", 500),
      ],
    })
  } else if (typeof params.status === "number") {
    filters.push(f(KEYS.responseStatus, "eq", "number", params.status))
  } else if (typeof params.status === "string") {
    const klass = STATUS_CLASS_RE.exec(params.status)
    if (klass) {
      const base = Number(klass[1]) * 100
      filters.push(
        f(KEYS.responseStatus, "gte", "number", base),
        f(KEYS.responseStatus, "lt", "number", base + 100),
      )
    }
  }
  if (params.path) {
    const wildcard = params.path.endsWith("*")
    const needle = wildcard ? params.path.slice(0, -1) : params.path
    if (needle) filters.push(f(KEYS.requestUrl, "includes", "string", needle))
  }
  if (params.requestId) filters.push(f(KEYS.requestId, "eq", "string", params.requestId))
  return filters
}

const groupValue = (agg: typeof AggregateWire.Type): string => {
  const v = nn(agg.groups)?.[0]?.value
  return v === null || v === undefined ? "" : String(v)
}

/**
 * `calculations[alias].aggregates` → group key → value. Selected by alias; falls back to the
 * positional index only when the response carries no aliases at all. Fails loudly when the
 * response is aliased but the requested alias is absent (a silent swap would corrupt stats).
 */
const readGroups = (
  result: CalculationsResult,
  alias: string,
  index: number,
  endpoint = TELEMETRY_QUERY_PATH,
): Effect.Effect<Map<string, number>, CloudflareApiError> =>
  Effect.gen(function* () {
    const calcs = nn(result.calculations) ?? []
    const anyAliased = calcs.some((c) => nn(c.alias) !== undefined)
    const calc = anyAliased ? calcs.find((c) => nn(c.alias) === alias) : calcs[index]
    if (anyAliased && calc === undefined) {
      return yield* new CloudflareApiError({
        status: 200,
        message: `telemetry response is missing calculation alias "${alias}" (got ${calcs.map((c) => nn(c.alias)).join(", ")})`,
        endpoint,
      })
    }
    const out = new Map<string, number>()
    for (const agg of nn(calc?.aggregates) ?? []) {
      const value = nn(agg.value) ?? nn(agg.count)
      if (value !== undefined) out.set(groupValue(agg), value)
    }
    return out
  })

/** Client-side guard: re-check the invocation against the requested filters. */
export const matchesFilters = (
  inv: Invocation,
  filters: { status?: EventsParams["status"]; path?: string | undefined },
): boolean => {
  const status = filters.status
  if (status === "error") {
    if (!(inv.outcome !== "ok" || (inv.status !== undefined && inv.status >= 500))) return false
  } else if (typeof status === "number") {
    if (inv.status !== status) return false
  } else if (typeof status === "string") {
    const klass = STATUS_CLASS_RE.exec(status)
    if (klass) {
      const base = Number(klass[1]) * 100
      if (inv.status === undefined || inv.status < base || inv.status >= base + 100) return false
    }
  }
  if (filters.path) {
    const wildcard = filters.path.endsWith("*")
    const needle = wildcard ? filters.path.slice(0, -1) : filters.path
    const actual = inv.trigger.path ?? (inv.trigger.url ? safePath(inv.trigger.url) : undefined)
    if (actual === undefined) return false
    if (wildcard ? !actual.startsWith(needle) : actual !== needle) return false
  }
  return true
}

const safePath = (url: string): string | undefined => {
  try {
    return new URL(url).pathname
  } catch {
    return undefined
  }
}

// ── Service ─────────────────────────────────────────────────────────

const DEFAULT_LIMIT = 50
/** Prefix of kvwn-synthesised time cursors (see `eventsWithId`). */
const TIME_CURSOR = "ts:"
const DEFAULT_TOP = 10
const HYDRATE_MAX_IDS = 100

export const layerTelemetry = Layer.effect(
  Telemetry,
  Effect.gen(function* () {
    const api = yield* CloudflareApi

    const query = <A>(body: TelemetryQuery, schema: Schema.Codec<A, unknown, never, never>) =>
      api.post(TELEMETRY_QUERY_PATH, body, schema)

    const queryEvents = (
      queryId: string,
      timeframe: { from: number; to: number },
      filters: ReadonlyArray<TelemetryFilter | TelemetryFilterGroup>,
      limit: number,
      extra: { offset?: string | undefined; needle?: string | undefined } = {},
    ) =>
      query(
        {
          queryId,
          timeframe,
          view: "events",
          limit: Math.min(TELEMETRY_MAX_LIMIT, limit),
          ...(extra.offset !== undefined ? { offset: extra.offset } : {}),
          parameters: {
            datasets: [TELEMETRY_DATASET],
            filters,
            filterCombination: "and",
            ...(extra.needle !== undefined
              ? { needle: { value: extra.needle, isRegex: false, matchCase: false } }
              : {}),
          },
        },
        EventsResultWire,
      ).pipe(
        Effect.map((r) => ({
          rows: nn(nn(r.events)?.events) ?? [],
          cursor: nn(nn(r.events)?.cursor) ?? nn(r.cursor),
        })),
      )

    const calculations = (
      queryId: string,
      timeframe: { from: number; to: number },
      filters: ReadonlyArray<TelemetryFilter>,
      calcs: ReadonlyArray<TelemetryCalculation>,
      groupBy: string,
    ) =>
      query(
        {
          queryId,
          timeframe,
          view: "calculations",
          limit: TELEMETRY_MAX_LIMIT,
          parameters: {
            datasets: [TELEMETRY_DATASET],
            filters,
            filterCombination: "and",
            calculations: calcs,
            groupBys: [{ type: "string", value: groupBy }],
          },
        },
        CalculationsResultWire,
      )

    /** Fetch invocation summary rows for requestIds that only had log rows. Best effort; warns. */
    const hydrate = (
      queryId: string,
      timeframe: { from: number; to: number },
      worker: string,
      rows: ReadonlyArray<EventRow>,
      warnings: Array<string> = [],
    ) =>
      Effect.gen(function* () {
        const withEvent = new Set<string>()
        const all = new Set<string>()
        for (const r of rows) {
          const id = nn(r.$metadata.requestId)
          if (!id) continue
          all.add(id)
          if (isEventRow(r)) withEvent.add(id)
        }
        const orphans = [...all].filter((id) => !withEvent.has(id)).slice(0, HYDRATE_MAX_IDS)
        if (orphans.length === 0) return rows
        const extra = yield* queryEvents(
          queryId,
          timeframe,
          [
            serviceFilter(worker),
            f(KEYS.type, "eq", "string", EVENT_ROW_TYPE),
            requestIdFilter(orphans),
          ],
          orphans.length,
        ).pipe(
          Effect.catchTag("CloudflareApiError", (e) => {
            warnings.push(
              `hydration failed for ${orphans.length} invocation(s); their outcome/status are unknown (${e.message})`,
            )
            return Effect.succeed({ rows: [] as ReadonlyArray<EventRow>, cursor: undefined })
          }),
        )
        const wanted = new Set(orphans)
        const merged = extra.rows.filter(
          (r) => isEventRow(r) && wanted.has(nn(r.$metadata.requestId) ?? ""),
        )
        return [...rows, ...merged]
      })

    /**
     * Filters on `$workers.*` keys only match invocation-summary rows, so a filtered query comes
     * back without its log/exception rows. Fetch those rows for the returned invocations.
     */
    const attachLogRows = (
      queryId: string,
      timeframe: { from: number; to: number },
      worker: string,
      rows: ReadonlyArray<EventRow>,
      warnings: Array<string>,
    ) =>
      Effect.gen(function* () {
        const ids = [
          ...new Set(rows.filter(isEventRow).map((r) => nn(r.$metadata.requestId) ?? "")),
        ].filter(Boolean)
        const merged: Array<EventRow> = [...rows]
        for (let i = 0; i < ids.length; i += HYDRATE_MAX_IDS) {
          const chunk = ids.slice(i, i + HYDRATE_MAX_IDS)
          const extra = yield* queryEvents(
            queryId,
            timeframe,
            [
              serviceFilter(worker),
              // Log rows are `cf-worker` in the real API, not `cf-worker-log`; exclude the
              // invocation summaries instead of naming the log type, so a renamed or added
              // log type keeps working. Verified against recorded rows (2026-09-09).
              f(KEYS.type, "neq", "string", EVENT_ROW_TYPE),
              requestIdFilter(chunk),
            ],
            TELEMETRY_MAX_LIMIT,
          ).pipe(
            Effect.catchTag("CloudflareApiError", (e) => {
              warnings.push(
                `could not fetch log rows for ${chunk.length} invocation(s); logs/exceptions may be empty (${e.message})`,
              )
              return Effect.succeed({ rows: [] as ReadonlyArray<EventRow>, cursor: undefined })
            }),
          )
          const wanted = new Set(chunk)
          for (const r of extra.rows) {
            if (!isEventRow(r) && wanted.has(nn(r.$metadata.requestId) ?? "")) merged.push(r)
          }
        }
        return merged
      })

    const eventsWithId = (queryId: string, params: EventsParams) =>
      Effect.gen(function* () {
        const limit = params.limit ?? DEFAULT_LIMIT
        // A cursor is either the server's opaque offset or a kvwn time cursor (`ts:<ms>`) that
        // continues just before the oldest invocation returned by a partially consumed page.
        const timeCursor = params.cursor?.startsWith(TIME_CURSOR)
          ? Number(params.cursor.slice(TIME_CURSOR.length))
          : undefined
        const timeframe = {
          from: params.from,
          to: timeCursor !== undefined ? Math.min(params.to, timeCursor - 1) : params.to,
        }
        const filters = eventFilters(params)
        const pageSize = Math.min(TELEMETRY_MAX_LIMIT, Math.max(50, limit * 10))
        const warnings: Array<string> = []
        const rows: Array<EventRow> = []
        const seen = new Set<string>()
        let cursor = timeCursor === undefined ? params.cursor : undefined
        let nextCursor: string | undefined
        let partial = false
        for (;;) {
          const page = yield* queryEvents(queryId, timeframe, filters, pageSize, {
            offset: cursor,
            needle: params.search,
          })
          for (const r of page.rows) {
            rows.push(r)
            seen.add(nn(r.$metadata.requestId) ?? nn(r.$metadata.id) ?? `row-${r.timestamp}`)
          }
          if (page.rows.length === 0) break
          if (seen.size > limit) {
            // Partially consumed page: continue by time below (a server cursor would skip rows).
            partial = true
            break
          }
          if (page.cursor === undefined) break
          if (seen.size === limit) {
            nextCursor = page.cursor
            break
          }
          cursor = page.cursor
        }
        const usesWorkerFilters = params.status !== undefined || params.path !== undefined
        const withLogs = usesWorkerFilters
          ? yield* attachLogRows(`${queryId}-logs`, timeframe, params.worker, rows, warnings)
          : rows
        const hydrated = yield* hydrate(
          `${queryId}-hydrate`,
          timeframe,
          params.worker,
          withLogs,
          warnings,
        )
        const assembled = assembleInvocations(hydrated, params.worker)
        const filtered = assembled.filter((inv) =>
          matchesFilters(inv, { status: params.status, path: params.path }),
        )
        if (filtered.length < assembled.length) {
          warnings.push(
            `${assembled.length - filtered.length} invocation(s) returned by the API did not match the requested filters and were dropped`,
          )
        }
        const invocations = filtered.slice(0, limit)
        if (partial || (nextCursor === undefined && filtered.length > limit)) {
          // Continue from just before the oldest invocation we returned (newest-first order).
          const oldest = invocations[invocations.length - 1]
          const ms = oldest ? Date.parse(oldest.timestamp) : Number.NaN
          if (!Number.isNaN(ms) && ms - 1 >= params.from) nextCursor = `${TIME_CURSOR}${ms}`
        }
        return {
          invocations,
          ...(nextCursor !== undefined ? { nextCursor } : {}),
          ...(warnings.length > 0 ? { warnings } : {}),
        }
      })

    const events: TelemetryShape["events"] = (params) => eventsWithId("kvwn-events", params)

    const errorGroups: TelemetryShape["errorGroups"] = ({ worker, from, to, top }) =>
      Effect.gen(function* () {
        const timeframe = { from, to }
        // Summary rows also carry level=error, but their `$metadata.error` is the request line
        // ("GET https://…/boom"), which would appear as an error group. Verified live 2026-09-10.
        const base = [
          serviceFilter(worker),
          f(KEYS.level, "eq", "string", "error"),
          f(KEYS.type, "neq", "string", EVENT_ROW_TYPE),
        ]
        const count: ReadonlyArray<TelemetryCalculation> = [{ operator: "count", alias: "count" }]

        const primary = yield* calculations("kvwn-error-groups", timeframe, base, count, KEYS.error)
        const byError = yield* readGroups(primary, "count", 0)
        const groups: Array<{ message: string; count: number; key: string }> = []
        for (const [message, n] of byError) {
          if (message !== "") groups.push({ message, count: n, key: KEYS.error })
        }
        if (byError.has("") || byError.size === 0) {
          const fallback = yield* calculations(
            "kvwn-error-groups-message",
            timeframe,
            [...base, f(KEYS.error, "is_null", "string")],
            count,
            KEYS.message,
          ).pipe(Effect.orElseSucceed((): CalculationsResult => ({})))
          for (const [message, n] of yield* readGroups(fallback, "count", 0)) {
            if (message !== "") groups.push({ message, count: n, key: KEYS.message })
          }
        }
        groups.sort((a, b) => b.count - a.count || a.message.localeCompare(b.message))
        const selected = groups.slice(0, top ?? DEFAULT_TOP)
        if (selected.length === 0) return []

        // `min/max(timestamp)` is accepted but returns no aggregates — timestamp is not a
        // usable calculation key (verified live 2026-09-10), and no other key carries the
        // event time. First/last seen therefore come from each group's sample and are
        // labelled approximate rather than being fetched with a query that cannot answer.
        const timesKnown = false
        const firstSeen = new Map<string, number>()
        const lastSeen = new Map<string, number>()

        return yield* Effect.forEach(
          selected,
          (g) =>
            Effect.gen(function* () {
              const sampleFilters = [
                serviceFilter(worker),
                f(g.key, "eq", "string", g.message),
                ...(g.key === KEYS.message ? [f(KEYS.level, "eq", "string", "error")] : []),
              ]
              const page = yield* queryEvents(
                "kvwn-error-sample",
                timeframe,
                sampleFilters,
                50,
              ).pipe(
                Effect.orElseSucceed(() => ({
                  rows: [] as ReadonlyArray<EventRow>,
                  cursor: undefined,
                })),
              )
              const rows = yield* hydrate("kvwn-error-sample-hydrate", timeframe, worker, page.rows)
              const sample = assembleInvocations(rows, worker)[0]
              const first = firstSeen.get(g.message)
              const last = lastSeen.get(g.message)
              const group: ErrorGroup = {
                message: g.message,
                count: g.count,
                firstSeen: first !== undefined ? iso(first) : (sample?.timestamp ?? iso(from)),
                lastSeen: last !== undefined ? iso(last) : (sample?.timestamp ?? iso(to)),
                sampleRequestIds: sample ? [sample.requestId] : [],
                sample,
                timesKnown: timesKnown && first !== undefined && last !== undefined,
              }
              return group
            }),
          { concurrency: 4 },
        )
      })

    const fleetStats: TelemetryShape["fleetStats"] = ({ from, to }) =>
      Effect.gen(function* () {
        const timeframe = { from, to }
        const eventOnly = f(KEYS.type, "eq", "string", EVENT_ROW_TYPE)
        const [requests, errors] = yield* Effect.all(
          [
            calculations(
              "kvwn-fleet-requests",
              timeframe,
              [eventOnly],
              [
                { operator: "count", alias: "requests" },
                { key: KEYS.wallTimeMs, operator: "p99", keyType: "number", alias: "p99" },
              ],
              KEYS.service,
            ),
            calculations(
              "kvwn-fleet-errors",
              timeframe,
              [eventOnly, f(KEYS.outcome, "neq", "string", "ok")],
              [{ operator: "count", alias: "errors" }],
              KEYS.service,
            ),
          ],
          { concurrency: 2 },
        )
        const counts = yield* readGroups(requests, "requests", 0)
        const p99 = yield* readGroups(requests, "p99", 1)
        const errs = yield* readGroups(errors, "errors", 0)
        const out = new Map<string, FleetStat>()
        for (const name of new Set([...counts.keys(), ...errs.keys()])) {
          if (name === "") continue
          const p = p99.get(name)
          out.set(name, {
            requests: counts.get(name) ?? 0,
            errors: errs.get(name) ?? 0,
            ...(p !== undefined ? { p99Ms: p } : {}),
          })
        }
        return out
      })

    return { events, errorGroups, fleetStats }
  }),
)
