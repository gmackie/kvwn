import type { Monitor, MonitorDetail } from "./api-types.ts"
import type { Env, SqlDatabase } from "./env.ts"
import { alertDeliverable } from "./environment-policy.ts"
import { DAY_MS, HOUR_MS, hourOf } from "./limits.ts"

const MINUTE = 60_000
const CHECK_TIMEOUT = 10_000
const MAX_CHECKS_PER_TICK = 60

/** Administrators can monitor public HTTPS endpoints. Redirects stay at the configured endpoint. */
export function monitorUrl(input: string): string | undefined {
  const url = URL.parse(input)
  if (
    !url ||
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.port ||
    url.hash ||
    url.search ||
    !/\.[a-z]{2,}$/i.test(url.hostname) ||
    /\.(?:localhost|local|internal|test|invalid|onion)$/i.test(url.hostname)
  )
    return undefined
  return url.toString()
}

const monitorColumns = `id, app_slug AS app, environment, slug, url, enabled, status,
  consecutive_failures AS consecutiveFailures, last_checked_at AS lastCheckedAt,
  last_status_code AS lastStatusCode, last_latency_ms AS lastLatencyMs`
type MonitorRow = Omit<Monitor, "enabled"> & { enabled: number }
const monitorOf = (row: MonitorRow): Monitor => ({ ...row, enabled: row.enabled === 1 })

export async function listMonitors(db: SqlDatabase, app: string | null): Promise<Monitor[]> {
  const rows = await db
    .prepare(`
    SELECT ${monitorColumns} FROM uptime_monitors ${app === null ? "" : "WHERE app_slug = ?"}
    ORDER BY app_slug, environment, slug
  `)
    .bind(...(app === null ? [] : [app]))
    .all<MonitorRow>()
  return rows.results.map(monitorOf)
}

export async function addMonitor(
  db: SqlDatabase,
  input: {
    app: string
    environment: string
    slug: string
    url: string
  },
): Promise<Monitor | null> {
  const row = await db
    .prepare(`
    INSERT INTO uptime_monitors (app_slug, environment, slug, url)
    VALUES (?, ?, ?, ?) ON CONFLICT (app_slug, environment, slug) DO NOTHING RETURNING ${monitorColumns}
  `)
    .bind(input.app, input.environment, input.slug, input.url)
    .first<MonitorRow>()
  return row && monitorOf(row)
}

export async function readMonitor(db: SqlDatabase, id: number): Promise<MonitorDetail | null> {
  const row = await db
    .prepare(`SELECT ${monitorColumns} FROM uptime_monitors WHERE id = ?`)
    .bind(id)
    .first<MonitorRow>()
  if (!row) return null
  const [hours, outages] = await Promise.all([
    db
      .prepare(`
      SELECT hour, checks, passed, ROUND(latency_ms * 1.0 / checks) AS averageLatencyMs
      FROM uptime_hourly WHERE monitor_id = ? ORDER BY hour DESC LIMIT 168
    `)
      .bind(id)
      .all<MonitorDetail["hourly"][number]>(),
    db
      .prepare(`
      SELECT started_at AS startedAt, recovered_at AS recoveredAt
      FROM uptime_outages WHERE monitor_id = ? ORDER BY started_at DESC LIMIT 30
    `)
      .bind(id)
      .all<MonitorDetail["outages"][number]>(),
  ])
  return { ...monitorOf(row), hourly: hours.results, outages: outages.results }
}

export async function probeMonitors(
  env: Env,
  scheduledTime: number,
  send: typeof fetch = fetch,
): Promise<void> {
  const minute = Math.floor(scheduledTime / MINUTE) * MINUTE
  const { results } = await env.DB.prepare(`
    SELECT id, url FROM uptime_monitors WHERE enabled = 1 AND (last_checked_at IS NULL OR last_checked_at < ?)
    ORDER BY last_checked_at, id LIMIT ${MAX_CHECKS_PER_TICK}
  `)
    .bind(minute)
    .all<{ id: number; url: string }>()
  for (let offset = 0; offset < results.length; offset += 5) {
    await Promise.all(
      results.slice(offset, offset + 5).map(async ({ id, url }) => {
        const started = Date.now()
        let status: number | null = null
        let success = false
        try {
          const response = await send(url, {
            redirect: "manual",
            signal: AbortSignal.timeout(CHECK_TIMEOUT),
            headers: { "user-agent": "KVWN Uptime", "cache-control": "no-cache" },
          })
          status = response.status
          success = response.ok
          await response.body?.cancel()
        } catch {
          // A failed connection or timeout has no HTTP status.
        }
        const latency = Math.max(0, Date.now() - started)
        await env.DB.batch([
          env.DB.prepare(`
          INSERT OR IGNORE INTO uptime_runs (monitor_id, minute, success, status_code, latency_ms)
          SELECT id, ?, ?, ?, ? FROM uptime_monitors
          WHERE id = ? AND enabled = 1 AND (last_checked_at IS NULL OR last_checked_at < ?)
        `).bind(minute, success ? 1 : 0, status, latency, id, minute),
          env.DB.prepare(`
          UPDATE uptime_monitors SET
            status = CASE WHEN ? THEN 'up'
              WHEN last_checked_at = ? AND consecutive_failures >= 1 THEN 'down'
              ELSE status END,
            consecutive_failures = CASE WHEN ? THEN 0 WHEN last_checked_at = ?
              THEN consecutive_failures + 1 ELSE 1 END,
            last_checked_at = ?, last_status_code = ?, last_latency_ms = ?
          WHERE id = ? AND enabled = 1 AND (last_checked_at IS NULL OR last_checked_at < ?)
        `).bind(
            success ? 1 : 0,
            minute - MINUTE,
            success ? 1 : 0,
            minute - MINUTE,
            minute,
            status,
            latency,
            id,
            minute,
          ),
        ])
      }),
    )
  }
}

interface Alert {
  id: string
  app_slug: string
  environment: string
  kind: string
  reference: string
  created_at: number
}

async function groupOverflow(db: SqlDatabase, now: number): Promise<void> {
  const closedHour = hourOf(now)
  const windowStart = closedHour - HOUR_MS
  const id = `'digest/' || alert_outbox.app_slug ||
    CASE WHEN environment = 'production' THEN '' ELSE '/' || environment END || '/' || ?`
  const available = `${alertDeliverable} AND created_at < ?
    AND kind NOT IN ('alert.digest', 'insight.weekly') AND delivered_at IS NULL AND digest_id IS NULL AND attempts = 0`
  await db.batch([
    db.prepare(`
      INSERT OR IGNORE INTO alert_outbox (id, app_slug, environment, kind, reference, created_at)
      SELECT ${id}, app_slug, environment, 'alert.digest', '', ?
      FROM alert_outbox WHERE ${available}
        AND 10 <= (SELECT COUNT(*) FROM alert_outbox AS recent WHERE recent.app_slug = alert_outbox.app_slug
          AND recent.environment = alert_outbox.environment
          AND recent.kind <> 'alert.digest' AND recent.delivered_at >= ? AND recent.delivered_at < ?)
      GROUP BY app_slug, environment
    `).bind(windowStart, closedHour, closedHour, windowStart, closedHour),
    db.prepare(`
      UPDATE alert_outbox SET digest_id = ${id} WHERE ${available}
        AND EXISTS (SELECT 1 FROM alert_outbox AS digest WHERE digest.id = ${id}
          AND digest.delivered_at IS NULL AND digest.attempts = 0)
    `).bind(windowStart, closedHour, windowStart),
  ])
}

const directBudget = `(kind = 'alert.digest' OR 10 > (
  SELECT COUNT(*) FROM alert_outbox AS recent WHERE recent.app_slug = alert_outbox.app_slug
    AND recent.environment = alert_outbox.environment
    AND recent.kind <> 'alert.digest' AND recent.digest_id IS NULL
    AND (recent.delivered_at > ? OR (recent.delivered_at IS NULL AND recent.retry_at > ?))
))`

export async function deliverAlerts(env: Env, now: number): Promise<void> {
  const { EMAIL, ALERT_FROM, ALERT_TO } = env
  if (!EMAIL || !ALERT_FROM || !ALERT_TO) return
  if (new Date(now).getUTCMinutes() < 5) await groupOverflow(env.DB, now)
  const pending = await env.DB.prepare(`
    SELECT id FROM alert_outbox WHERE ${alertDeliverable}
      AND delivered_at IS NULL AND digest_id IS NULL AND retry_at <= ? AND attempts < 5
      AND ${directBudget}
    ORDER BY CASE WHEN kind LIKE 'uptime.%' THEN 0
      WHEN kind IN ('worker.budget-burn', 'change.error-spike') THEN 1 ELSE 2 END, created_at LIMIT 20
  `)
    .bind(now, now - HOUR_MS, now)
    .all<{ id: string }>()

  for (const { id } of pending.results) {
    const item = await env.DB.prepare(`
      UPDATE alert_outbox SET attempts = attempts + 1, retry_at = ?
      WHERE id = ? AND delivered_at IS NULL AND digest_id IS NULL AND retry_at <= ?
        AND ${alertDeliverable}
        AND ${directBudget}
      RETURNING id, app_slug, environment, kind, reference, created_at
    `)
      .bind(now + MINUTE * 5, id, now, now - HOUR_MS, now)
      .first<Alert>()
    if (!item) continue
    try {
      const weekly = item.kind === "insight.weekly"
      const subject = weekly ? "KVWN weekly insights" : `KVWN ${item.kind.replaceAll(".", " ")} · ${item.app_slug}`
      const incident = await env.DB.prepare(
        "SELECT incident_id AS id FROM incident_timeline WHERE alert_id = ?",
      ).bind(item.id).first<{ id: number }>()
      const counts = item.kind === "alert.digest"
        ? await env.DB.prepare(
            "SELECT kind, COUNT(*) AS count FROM alert_outbox WHERE digest_id = ? GROUP BY kind ORDER BY kind",
          ).bind(item.id).all<{ kind: string; count: number }>()
        : undefined
      await EMAIL.send({
        from: ALERT_FROM,
        to: ALERT_TO,
        subject,
        text: weekly
          ? `${item.reference}${env.STATION_URL ? `\n\n${env.STATION_URL}/app/insights/active` : ""}`
          : counts ? `${item.app_slug} · ${item.environment}\n${counts.results.map((row) =>
              `${row.kind.replaceAll(".", " ")} · ${row.count}`).join("\n")}${env.STATION_URL
              ? `\n${env.STATION_URL}/app/${item.app_slug}` : ""}`
          : `${item.app_slug} · ${item.environment}\n${item.kind} ${item.reference}\n${new Date(item.created_at).toISOString()}${
              incident && env.STATION_URL ? `\n${env.STATION_URL}/app/incidents/${incident.id}` : ""
            }`,
      })
      await env.DB.prepare("UPDATE alert_outbox SET delivered_at = ? WHERE id = ?")
        .bind(now, id)
        .run()
    } catch {
      console.warn("KVWN alert delivery failed", { id })
    }
  }
}

export async function cleanMonitoringHistory(db: SqlDatabase, now: number): Promise<void> {
  await db.batch([
    db
      .prepare(
        "DELETE FROM uptime_runs WHERE rowid IN (SELECT rowid FROM uptime_runs WHERE minute < ? LIMIT 10000)",
      )
      .bind(now - DAY_MS * 7),
    db
      .prepare(
        "DELETE FROM events WHERE rowid IN (SELECT rowid FROM events WHERE received_at < ? LIMIT 1000)",
      )
      .bind(now - DAY_MS * 31),
  ])
}
