import { isRecord } from "@kvwn/intake"
import type { ResourceMetricKind, ResourceMetricsBinding, ResourceMetricsSample } from "./api-types.ts"
import type { Env, SqlDatabase } from "./env.ts"
import { DAY_MS, HOUR_MS, dayOf } from "./limits.ts"
import { settledWorkerHour } from "./worker-metrics.ts"

const groupLimit = 1000
const queueQuery = `query KvwnQueues($account: string!, $start: Time!, $end: Time!, $ids: [string!]) {
  viewer { accounts(filter: { accountTag: $account }) {
    queueMessageOperationsAdaptiveGroups(limit: ${groupLimit}, filter: {
      datetime_geq: $start, datetime_lt: $end, queueId_in: $ids
    }) {
      dimensions { queueId datetimeHour actionType outcome }
      count
      avg { lagTime }
    }
    queueBacklogAdaptiveGroups(limit: ${groupLimit}, filter: {
      datetime_geq: $start, datetime_lt: $end, queueId_in: $ids
    }) {
      dimensions { queueId datetimeHour }
      avg { messages bytes }
    }
  } }
}`

const d1Query = `query KvwnD1($account: string!, $start: Date, $end: Date, $ids: [string!]) {
  viewer { accounts(filter: { accountTag: $account }) {
    d1AnalyticsAdaptiveGroups(limit: ${groupLimit}, filter: {
      date_geq: $start, date_leq: $end, databaseId_in: $ids
    }) {
      dimensions { databaseId date }
      sum { readQueries writeQueries rowsRead rowsWritten }
      quantiles { queryBatchTimeMsP90 }
    }
    d1StorageAdaptiveGroups(limit: ${groupLimit}, filter: {
      date_geq: $start, date_leq: $end, databaseId_in: $ids
    }) {
      dimensions { databaseId date }
      max { databaseSizeBytes }
    }
  } }
}`

const bindingFields = "b.kind, b.resource_id AS id, b.name, p.slug AS project, p.app_slug AS app, b.environment"
const scope = `(? IS NULL OR p.app_slug = ?) AND (? IS NULL OR b.environment = ?)
  AND (? IS NULL OR b.kind = ?)`

export function bindResourceMetrics(
  db: SqlDatabase, kind: ResourceMetricKind, id: string, name: string, project: number, environment: string,
) {
  return db.prepare(`
    INSERT INTO resource_metrics_bindings (kind, resource_id, name, project_id, environment)
    SELECT ?, ?, ?, p.id, e.environment FROM projects p JOIN app_environments e ON e.app_slug = p.app_slug
    WHERE p.id = ? AND e.environment = ?
    ON CONFLICT (kind, resource_id) DO NOTHING RETURNING resource_id
  `).bind(kind, id, name, project, environment).first()
}

export async function listResourceMetrics(
  db: SqlDatabase,
  filter: { app: string | null; environment: string | null; kind?: ResourceMetricKind | null },
  now: number,
  days: number,
  limit: number,
  latest = false,
) {
  const { app, environment, kind = null } = filter
  const params = [app, app, environment, environment, kind, kind]
  const [bindings, rows] = await Promise.all([
    db.prepare(`
      SELECT ${bindingFields} FROM resource_metrics_bindings b JOIN projects p ON p.id = b.project_id
      WHERE ${scope} ORDER BY b.kind, b.name, b.resource_id
    `).bind(...params).all<ResourceMetricsBinding>(),
    db.prepare(`
      SELECT ${bindingFields}, m.bucket AS start, m.values_json AS metrics FROM resource_metrics_samples m
      JOIN resource_metrics_bindings b ON m.kind = b.kind AND m.resource_id = b.resource_id
      JOIN projects p ON p.id = b.project_id
      WHERE ${scope} AND m.bucket >= ?
        AND (? = 0 OR m.bucket = (
          SELECT MAX(bucket) FROM resource_metrics_samples WHERE kind = m.kind AND resource_id = m.resource_id
        ))
      ORDER BY m.bucket DESC, b.kind, b.resource_id LIMIT ?
    `).bind(...params, dayOf(now) - (days - 1) * DAY_MS, latest ? 1 : 0, limit)
      .all<ResourceMetricsBinding & { start: number; metrics: string }>(),
  ])
  const samples: ResourceMetricsSample[] = rows.results.map(({ metrics, ...binding }) => ({
    ...binding,
    period: binding.kind === "queue" ? "hour" : "day",
    values: JSON.parse(metrics) as ResourceMetricsSample["values"],
  }))
  return { bindings: bindings.results, samples }
}

const metric = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null

interface Reading {
  readonly id: string
  readonly start: number
  readonly values: Record<string, number | null>
  lagSum: number
  lagReads: number
}

function collectionRows(account: Record<string, unknown>, key: string) {
  const rows = account[key]
  if (!Array.isArray(rows) || rows.length >= groupLimit) {
    throw new Error(`Cloudflare ${key} analytics missing or truncated`)
  }
  return rows.filter(isRecord)
}

function queueReadings(
  data: Record<string, unknown>,
  readingFor: (row: Record<string, unknown>) => Reading | undefined,
) {
  for (const row of collectionRows(data, "queueMessageOperationsAdaptiveGroups")) {
    if (!isRecord(row.dimensions)) continue
    const count = metric(row.count)
    if (count === null) continue
    const reading = readingFor(row)
    if (!reading) continue
    const { actionType, outcome } = row.dimensions
    const { values } = reading
    values.writes = (values.writes ?? 0) + (actionType === "WriteMessage" ? count : 0)
    values.reads = (values.reads ?? 0) + (actionType === "ReadMessage" ? count : 0)
    values.deletes = (values.deletes ?? 0) + (actionType === "DeleteMessage" ? count : 0)
    values.deadLetters = (values.deadLetters ?? 0) + (outcome === "dlq" ? count : 0)
    const lag = isRecord(row.avg) ? metric(row.avg.lagTime) : null
    if (actionType === "ReadMessage" && lag !== null && count > 0) {
      reading.lagSum += lag * count
      reading.lagReads += count
      values.lagMs = reading.lagSum / reading.lagReads
    }
  }
  for (const row of collectionRows(data, "queueBacklogAdaptiveGroups")) {
    if (!isRecord(row.avg)) continue
    const reading = readingFor(row)
    if (!reading) continue
    reading.values.backlog = metric(row.avg.messages)
    reading.values.backlogBytes = metric(row.avg.bytes)
  }
}

function d1Readings(
  data: Record<string, unknown>,
  readingFor: (row: Record<string, unknown>) => Reading | undefined,
) {
  for (const row of collectionRows(data, "d1AnalyticsAdaptiveGroups")) {
    if (!isRecord(row.sum)) continue
    const reading = readingFor(row)
    if (!reading) continue
    for (const field of ["readQueries", "writeQueries", "rowsRead", "rowsWritten"]) {
      reading.values[field] = metric(row.sum[field])
    }
    reading.values.queryP90Ms = isRecord(row.quantiles) ? metric(row.quantiles.queryBatchTimeMsP90) : null
  }
  for (const row of collectionRows(data, "d1StorageAdaptiveGroups")) {
    if (!isRecord(row.max)) continue
    const reading = readingFor(row)
    if (reading) reading.values.sizeBytes = metric(row.max.databaseSizeBytes)
  }
}

async function fetchReadings(
  kind: ResourceMetricKind, account: string, token: string, ids: string[], now: number, send: typeof fetch,
) {
  const hourly = kind === "queue"
  const width = hourly ? HOUR_MS : DAY_MS
  const last = hourly ? settledWorkerHour(now) : dayOf(now)
  const first = last - (hourly ? 2 : 1) * width
  const iso = (ms: number) => new Date(ms).toISOString()
  const start = hourly ? iso(first) : iso(first).slice(0, 10)
  const end = hourly ? iso(last + width) : iso(last).slice(0, 10)
  const response = await send("https://api.cloudflare.com/client/v4/graphql", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ query: hourly ? queueQuery : d1Query, variables: { account, start, end, ids } }),
    signal: AbortSignal.timeout(15_000),
  })
  if (!response.ok) throw new Error(`Cloudflare ${kind} analytics HTTP ${response.status}`)
  const body: unknown = await response.json()
  if (!isRecord(body) || (Array.isArray(body.errors) && body.errors.length) ||
    !isRecord(body.data) || !isRecord(body.data.viewer) || !Array.isArray(body.data.viewer.accounts)) {
    throw new Error(`Cloudflare ${kind} analytics response unavailable`)
  }
  const data: unknown = body.data.viewer.accounts[0]
  if (!isRecord(data)) throw new Error(`Cloudflare ${kind} analytics account unavailable`)
  const allowed = new Set(ids)
  const readings = new Map<string, Reading>()
  const readingFor = (row: Record<string, unknown>) => {
    if (!isRecord(row.dimensions)) return undefined
    const id = row.dimensions[hourly ? "queueId" : "databaseId"]
    const time = row.dimensions[hourly ? "datetimeHour" : "date"]
    if (typeof id !== "string" || !allowed.has(id) || typeof time !== "string") return undefined
    const bucket = Date.parse(time)
    if (!Number.isFinite(bucket) || bucket < first || bucket > last || bucket % width !== 0) return undefined
    const key = `${id}/${bucket}`
    const saved = readings.get(key)
    if (saved) return saved
    const reading: Reading = { id, start: bucket, values: {}, lagSum: 0, lagReads: 0 }
    readings.set(key, reading)
    return reading
  }
  if (hourly) queueReadings(data, readingFor)
  else d1Readings(data, readingFor)
  return readings.values()
}

export async function collectResourceMetrics(env: Env, now: number, send: typeof fetch = fetch) {
  const { CF_ANALYTICS_ACCOUNT_ID: account, CF_ANALYTICS_TOKEN: token, DB: db } = env
  if (!account || !token || new Date(now).getUTCMinutes() < 15) return
  const hour = settledWorkerHour(now)
  const results = await Promise.allSettled((["queue", "d1"] as const).map(async (kind) => {
    const state = await db.prepare(`
      SELECT completed_hour AS completedHour, attempted_at AS attemptedAt FROM resource_metrics_collection WHERE kind = ?
    `).bind(kind).first<{ completedHour: number; attemptedAt: number }>()
    if (state && (state.completedHour >= hour || state.attemptedAt > now - 300_000)) return
    const { results: bindings } = await db.prepare(`
      SELECT resource_id AS id FROM resource_metrics_bindings WHERE kind = ? ORDER BY resource_id
    `).bind(kind).all<{ id: string }>()
    if (!bindings.length) return
    const claim = await db.prepare(`
      UPDATE resource_metrics_collection SET attempted_at = ?
      WHERE kind = ? AND completed_hour < ? AND attempted_at <= ? RETURNING kind
    `).bind(now, kind, hour, now - 300_000).first()
    if (!claim) return
    for (let offset = 0; offset < bindings.length; offset += 16) {
      const ids = bindings.slice(offset, offset + 16).map(({ id }) => id)
      const readings = await fetchReadings(kind, account, token, ids, now, send)
      const writes = [...readings].map(({ id, start, values }) => db.prepare(`
        INSERT INTO resource_metrics_samples (kind, resource_id, bucket, values_json) VALUES (?, ?, ?, ?)
        ON CONFLICT (kind, resource_id, bucket) DO UPDATE SET values_json = excluded.values_json
        WHERE resource_metrics_samples.values_json <> excluded.values_json
      `).bind(kind, id, start, JSON.stringify(values)))
      if (writes.length) await db.batch(writes)
    }
    await db.batch([
      db.prepare(`
        UPDATE resource_metrics_collection SET completed_hour = MAX(completed_hour, ?) WHERE kind = ?
      `).bind(hour, kind),
      db.prepare(`
        DELETE FROM resource_metrics_samples WHERE rowid IN (
          SELECT rowid FROM resource_metrics_samples WHERE kind = ? AND bucket < ? LIMIT 2000
        )
      `).bind(kind, dayOf(now) - 89 * DAY_MS),
    ])
  }))
  const failure = results.find((result) => result.status === "rejected")
  if (failure) throw failure.reason
}
