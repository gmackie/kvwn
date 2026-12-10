import { isRecord } from "@kvwn/intake"
import type { WorkerMetrics, WorkerMetricsBinding } from "./api-types.ts"
import type { Env, SqlDatabase } from "./env.ts"
import { DAY_MS, HOUR_MS, hourOf } from "./limits.ts"

// Leave the Cloudflare analytics pipeline time to publish the previous hour.
const settleDelay = 15 * 60_000
export const WORKER_ERROR_BUDGET = 0.001
export const settledWorkerHour = (now: number) => hourOf(now - settleDelay) - HOUR_MS

const query = `query KvwnWorkerMetrics($account: string, $from: string, $to: string, $scripts: [string!]) {
  viewer {
    accounts(filter: {accountTag: $account}) {
      workersInvocationsAdaptive(limit: 1000, filter: {
        datetime_geq: $from, datetime_lt: $to, scriptName_in: $scripts
      }) {
        dimensions { datetimeHour scriptName }
        sum { requests errors cpuTimeUs }
        quantiles { cpuTimeP50 cpuTimeP99 wallTimeP95 }
      }
    }
  }
}`

const bindingFields = "b.script, p.app_slug AS app, p.slug AS project, b.environment"
const metricFields = `requests, errors, cpu_total_us AS cpuTotalUs, cpu_p50_us AS cpuP50Us,
  cpu_p99_us AS cpuP99Us, wall_p95_us AS wallP95Us`

export function bindWorkerMetrics(
  db: SqlDatabase, script: string, projectId: number, environment: string,
) {
  return db.prepare(`
    INSERT INTO worker_metrics_bindings (script, project_id, environment)
    SELECT ?, p.id, ? FROM projects p JOIN app_environments e ON e.app_slug = p.app_slug
    WHERE p.id = ? AND e.environment = ?
    ON CONFLICT (script) DO NOTHING
    RETURNING script, project_id AS projectId, environment
  `).bind(script, environment, projectId, environment).first<{
    script: string; projectId: number; environment: string
  }>()
}

export async function listWorkerMetrics(
  db: SqlDatabase,
  now: number,
  app: string | null,
  environment: string | null,
  days: number,
  limit = 200,
  latest = false,
) {
  const [bindings, rows, state] = await Promise.all([
    db.prepare(`
      SELECT ${bindingFields} FROM worker_metrics_bindings b JOIN projects p ON p.id = b.project_id
      WHERE (? IS NULL OR p.app_slug = ?) AND (? IS NULL OR b.environment = ?) ORDER BY b.script
    `).bind(app, app, environment, environment).all<WorkerMetricsBinding>(),
    db.prepare(`
      SELECT ${bindingFields}, m.hour, ${metricFields} FROM worker_hourly m
      JOIN worker_metrics_bindings b ON b.script = m.script JOIN projects p ON p.id = b.project_id
      WHERE m.hour >= ? AND m.hour < ? AND (? IS NULL OR p.app_slug = ?) AND (? IS NULL OR b.environment = ?)
        AND (? = 0 OR m.hour = (SELECT MAX(hour) FROM worker_hourly WHERE script = m.script AND hour < ?))
      ORDER BY m.hour DESC, m.script LIMIT ?
    `).bind(hourOf(now - days * DAY_MS), now, app, app, environment, environment, latest ? 1 : 0, now, limit).all<WorkerMetrics>(),
    db.prepare("SELECT completed_at AS collectedAt FROM worker_metrics_evaluation WHERE id = 1")
      .first<{ collectedAt: number }>(),
  ])
  return { bindings: bindings.results, hourly: rows.results, collectedAt: state?.collectedAt || null }
}

const number = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null

export async function collectWorkerMetrics(env: Env, now: number, send: typeof fetch = fetch) {
  const { CF_ANALYTICS_ACCOUNT_ID: account, CF_ANALYTICS_TOKEN: token, DB: db } = env
  const to = hourOf(now)
  if (!account || !token || settledWorkerHour(now) < to - HOUR_MS) return
  const state = await db.prepare(`
    SELECT completed_at AS collectedAt, attempted_at AS attemptedAt
    FROM worker_metrics_evaluation WHERE id = 1
  `).first<{ collectedAt: number; attemptedAt: number }>()
  if (state && (state.collectedAt >= to || state.attemptedAt + 300000 > now)) return
  const { results } = await db.prepare("SELECT script FROM worker_metrics_bindings ORDER BY script LIMIT 200")
    .all<{ script: string }>()
  if (!results.length) return
  const claim = await db.prepare(`
    UPDATE worker_metrics_evaluation SET attempted_at = ? WHERE id = 1
      AND completed_at < ? AND attempted_at <= ? RETURNING id
  `).bind(now, to, now - 300000).first()
  if (!claim) return
  const scripts = new Set(results.map((row) => row.script))
  const from = to - 3 * HOUR_MS
  const response = await send("https://api.cloudflare.com/client/v4/graphql", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({
      query, variables: { account, from: new Date(from).toISOString(), to: new Date(to).toISOString(), scripts: [...scripts] },
    }),
    signal: AbortSignal.timeout(15_000),
  })
  if (!response.ok) throw new Error(`Cloudflare Workers analytics HTTP ${response.status}`)
  const payload: unknown = await response.json()
  if (!isRecord(payload) || (Array.isArray(payload.errors) && payload.errors.length) ||
    !isRecord(payload.data) || !isRecord(payload.data.viewer) || !Array.isArray(payload.data.viewer.accounts))
    throw new Error("Cloudflare Workers analytics response unavailable")
  const data: unknown = payload.data.viewer.accounts[0]
  if (!isRecord(data) || !Array.isArray(data.workersInvocationsAdaptive))
    throw new Error("Cloudflare Workers analytics account unavailable")
  const rows: unknown[] = data.workersInvocationsAdaptive
  for (let offset = 0; offset < rows.length; offset += 50) {
    const statements = rows.slice(offset, offset + 50).flatMap((row) => {
      if (!isRecord(row) || !isRecord(row.dimensions) || !isRecord(row.sum)) return []
      const { scriptName, datetimeHour } = row.dimensions
      if (typeof scriptName !== "string" || !scripts.has(scriptName) || typeof datetimeHour !== "string") return []
      const hour = Date.parse(datetimeHour)
      if (!Number.isFinite(hour) || hour < from || hour >= to || hourOf(hour) !== hour) return []
      const requests = number(row.sum.requests)
      const errors = number(row.sum.errors)
      if (requests === null || errors === null || requests < errors) return []
      const quantiles = isRecord(row.quantiles) ? row.quantiles : {}
      return [db.prepare(`
        INSERT INTO worker_hourly (script, hour, requests, errors, cpu_total_us, cpu_p50_us, cpu_p99_us, wall_p95_us)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (script, hour) DO UPDATE SET requests = excluded.requests, errors = excluded.errors,
          cpu_total_us = excluded.cpu_total_us, cpu_p50_us = excluded.cpu_p50_us, cpu_p99_us = excluded.cpu_p99_us,
          wall_p95_us = excluded.wall_p95_us
      `).bind(scriptName, hour, requests, errors, number(row.sum.cpuTimeUs), number(quantiles.cpuTimeP50),
        number(quantiles.cpuTimeP99), number(quantiles.wallTimeP95))]
    })
    if (statements.length) await db.batch(statements)
  }
  await db.batch([
    db.prepare("UPDATE worker_metrics_evaluation SET completed_at = MAX(completed_at, ?) WHERE id = 1").bind(now),
    db.prepare("DELETE FROM worker_hourly WHERE rowid IN (SELECT rowid FROM worker_hourly WHERE hour < ? LIMIT 2000)")
      .bind(now - 90 * DAY_MS),
  ])
}
