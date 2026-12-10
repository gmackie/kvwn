import type { EnvironmentPolicy } from "./api-types.ts"
import type { Env, SqlDatabase } from "./env.ts"
import { DAY_MS } from "./limits.ts"

export const DEFAULT_RAW_RETENTION_DAYS = 30

const policyFields = `app_slug AS app, environment,
  COALESCE(alerts_enabled, environment = 'production') AS alertsEnabled,
  COALESCE(raw_retention_days, ${DEFAULT_RAW_RETENTION_DAYS}) AS rawRetentionDays`

type PolicyRow = Omit<EnvironmentPolicy, "alertsEnabled"> & { alertsEnabled: number }

const policyOf = (row: PolicyRow | null): EnvironmentPolicy | null =>
  row && { ...row, alertsEnabled: row.alertsEnabled === 1 }

export async function readEnvironmentPolicy(db: SqlDatabase, app: string, environment: string) {
  const row = await db.prepare(`
    SELECT ${policyFields} FROM app_environments WHERE app_slug = ? AND environment = ?
  `).bind(app, environment).first<PolicyRow>()
  return policyOf(row)
}

export async function setEnvironmentPolicy(
  db: SqlDatabase,
  app: string,
  environment: string,
  input: { alertsEnabled?: boolean; rawRetentionDays?: number },
  now: number,
) {
  const alerts = input.alertsEnabled === undefined ? null : Number(input.alertsEnabled)
  const row = await db.prepare(`
    UPDATE app_environments SET
      alerts_since = CASE WHEN ? IS NOT NULL AND ? <> COALESCE(alerts_enabled, environment = 'production')
        THEN ? ELSE alerts_since END,
      alerts_enabled = COALESCE(?, alerts_enabled),
      raw_retention_days = COALESCE(?, raw_retention_days)
    WHERE app_slug = ? AND environment = ?
    RETURNING ${policyFields}
  `).bind(alerts, alerts, now, alerts, input.rawRetentionDays ?? null, app, environment).first<PolicyRow>()
  return policyOf(row)
}

// Outbox rows also provide incident history. Delivery reads the current policy, and enabling
// mail starts a new window instead of sending everything that accumulated while it was off.
export const alertDeliverable = `COALESCE((
  SELECT COALESCE(e.alerts_enabled, e.environment = 'production') AND alert_outbox.created_at >= e.alerts_since
  FROM app_environments e WHERE e.app_slug = alert_outbox.app_slug AND e.environment = alert_outbox.environment
), alert_outbox.environment = 'production')`

export async function cleanRawEvents(env: Env, now: number) {
  const { results } = await env.DB.prepare(`
    SELECT e.rowid AS id, e.object_key AS key
    FROM app_environments a
    JOIN projects p ON p.app_slug = a.app_slug
    JOIN events e ON e.project_id = p.id AND COALESCE(e.environment, 'production') = a.environment
    WHERE a.raw_retention_days < ${DEFAULT_RAW_RETENTION_DAYS}
      AND e.received_at <= ? - a.raw_retention_days * ?
    ORDER BY e.received_at LIMIT 1000
  `).bind(now, DAY_MS).all<{ id: number; key: string }>()
  for (let offset = 0; offset < results.length; offset += 50) {
    const expired = results.slice(offset, offset + 50)
    await env.EVENTS.delete(expired.map(({ key }) => key))
    await env.DB.batch(expired.map(({ id, key }) =>
      env.DB.prepare("DELETE FROM events WHERE rowid = ? AND object_key = ?").bind(id, key),
    ))
  }
}
