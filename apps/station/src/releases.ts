import type { ReleaseChange, ReleaseHealth } from "./api-types.ts"
import type { SqlDatabase } from "./env.ts"
import { DAY_MS, hourOf } from "./limits.ts"

export const CHANGE_KINDS = ["deploy", "rollback", "build", "ota", "store", "migration"] as const

interface SignalFilter {
  readonly app?: string | undefined
  readonly environment?: string | undefined
  readonly project?: number | undefined
  readonly days: number
  readonly limit: number
}

function signalFilter(filter: SignalFilter, environment: string) {
  const where: string[] = []
  const values: Array<string | number> = []
  if (filter.app) {
    where.push("p.app_slug = ?")
    values.push(filter.app)
  }
  if (filter.environment) {
    where.push(`${environment} = ?`)
    values.push(filter.environment)
  }
  if (filter.project !== undefined) {
    where.push("p.id = ?")
    values.push(filter.project)
  }
  return { sql: where.map((condition) => `AND ${condition}`).join(" "), values }
}

const changeFields = `id, project_id AS projectId, environment, release, kind, source,
  external_id AS externalId, occurred_at AS occurredAt`

export async function recordChange(
  db: SqlDatabase,
  input: Omit<ReleaseChange, "id">,
): Promise<{ change: ReleaseChange; created: boolean } | undefined> {
  const key = [input.projectId, input.environment, input.source, input.externalId]
  const change = await db
    .prepare(`
      INSERT INTO release_changes (project_id, environment, source, external_id, release, kind, occurred_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (project_id, environment, source, external_id) DO NOTHING
      RETURNING ${changeFields}
    `)
    .bind(...key, input.release, input.kind, input.occurredAt)
    .first<ReleaseChange>()
  if (change) return { change, created: true }

  const existing = await db
    .prepare(`
      SELECT ${changeFields} FROM release_changes
      WHERE project_id = ? AND environment = ? AND source = ? AND external_id = ?
    `)
    .bind(...key)
    .first<ReleaseChange>()
  if (existing?.release === input.release && existing.kind === input.kind) {
    return { change: existing, created: false }
  }
}

export async function listChanges(
  db: SqlDatabase,
  filter: SignalFilter,
  now: number,
): Promise<ReleaseChange[]> {
  const predicates = signalFilter(filter, "c.environment")
  const rows = await db
    .prepare(`
      SELECT c.id, c.project_id AS projectId, c.environment, c.release, c.kind, c.source,
        c.external_id AS externalId, c.occurred_at AS occurredAt, p.slug AS project
      FROM release_changes c JOIN projects p ON p.id = c.project_id
      WHERE c.occurred_at >= ? ${predicates.sql}
      ORDER BY c.occurred_at DESC, c.id DESC LIMIT ?
    `)
    .bind(now - filter.days * DAY_MS, ...predicates.values, filter.limit)
    .all<ReleaseChange>()
  return rows.results
}

export async function listReleases(
  db: SqlDatabase,
  filter: SignalFilter,
  now: number,
): Promise<ReleaseHealth[]> {
  const sessionFilter = signalFilter(filter, "s.environment")
  const changeFilter = signalFilter(filter, "c.environment")
  const rows = await db
    .prepare(`
      WITH signals AS (
        SELECT s.project_id, s.environment, s.release, MAX(s.hour) AS last_session, NULL AS last_change,
          SUM(s.started) AS started, SUM(s.exited) AS exited, SUM(s.errored) AS errored,
          SUM(s.crashed) AS crashed, SUM(s.abnormal) AS abnormal
        FROM session_hourly s JOIN projects p ON p.id = s.project_id
        WHERE s.hour >= ? ${sessionFilter.sql}
        GROUP BY s.project_id, s.environment, s.release
        UNION ALL
        SELECT c.project_id, c.environment, c.release, NULL, MAX(c.occurred_at), 0, 0, 0, 0, 0
        FROM release_changes c JOIN projects p ON p.id = c.project_id
        WHERE c.occurred_at >= ? ${changeFilter.sql}
        GROUP BY c.project_id, c.environment, c.release
      ), releases AS (
        SELECT project_id, environment, release, MAX(last_session) AS lastSessionHour,
          MAX(last_change) AS lastChangedAt, SUM(started) AS started, SUM(exited) AS exited,
          SUM(errored) AS errored, SUM(crashed) AS crashed, SUM(abnormal) AS abnormal
        FROM signals GROUP BY project_id, environment, release
      )
      SELECT r.project_id AS projectId, p.slug AS project, r.environment, r.release, r.lastSessionHour,
        r.lastChangedAt, r.started, r.exited, r.errored, r.crashed, r.abnormal,
        CASE WHEN r.started > 0 AND r.crashed <= r.started
          THEN 1 - 1.0 * r.crashed / r.started END AS crashFreeRate,
        1.0 * r.started / NULLIF(SUM(r.started) OVER (PARTITION BY r.project_id, r.environment), 0)
          AS adoption
      FROM releases r JOIN projects p ON p.id = r.project_id
      ORDER BY MAX(COALESCE(r.lastSessionHour, 0), COALESCE(r.lastChangedAt, 0)) DESC,
        r.project_id, r.environment, r.release
      LIMIT ?
    `)
    .bind(
      hourOf(now - filter.days * DAY_MS),
      ...sessionFilter.values,
      now - filter.days * DAY_MS,
      ...changeFilter.values,
      filter.limit,
    )
    .all<ReleaseHealth>()
  return rows.results
}

/** Enqueue at most one crash-free alert per service release and UTC day. */
export async function alertReleaseHealth(db: SqlDatabase, now: number): Promise<void> {
  await db
    .prepare(`
      INSERT OR IGNORE INTO alert_outbox (id, app_slug, environment, kind, reference, created_at)
      SELECT 'release.crash-free/' || s.project_id || '/' || s.release ||
        CASE WHEN s.environment = 'production' THEN '' ELSE '/' || s.environment END || '/' || ?,
        p.app_slug, s.environment, 'release.crash-free', p.slug || '/' || s.release, ?
      FROM session_hourly s JOIN projects p ON p.id = s.project_id
      LEFT JOIN app_environments e ON e.app_slug = p.app_slug AND e.environment = s.environment
      WHERE COALESCE(e.alerts_enabled, s.environment = 'production') AND s.hour >= ? AND s.hour < ?
        AND p.platform IN ('react-native', 'cocoa', 'java', 'ios', 'android')
      GROUP BY s.project_id, s.environment, s.release
      HAVING SUM(s.started) >= 50 AND SUM(s.crashed) <= SUM(s.started)
        AND SUM(s.crashed) * 200 > SUM(s.started)
    `)
    .bind(Math.floor(now / DAY_MS), now, hourOf(now) - DAY_MS, hourOf(now))
    .run()
}
