import type { AppSummary, ProjectKey, ServiceEnvironment } from "./api-types.ts"
import type { SqlDatabase } from "./env.ts"
import { DEFAULT_LIMITS, dayOf, hourOf } from "./limits.ts"
import { PRODUCTION } from "./projects.ts"

interface AppRow {
  slug: string
  name: string
}

interface ServiceRow {
  app_slug: string
  id: number
  slug: string
  name: string
  platform: string | null
  environment: string
  events_per_day: number | null
  paused_until: number | null
  active_keys: number
  accepted_today: number
  last_report_hour: number | null
  destination: ServiceEnvironment["destination"]
  configured_at: number | null
}

function reportState(row: ServiceRow): ServiceEnvironment["reportState"] {
  const { last_report_hour: hour, configured_at: configured, destination } = row
  if (hour === null) return "awaiting"
  if (destination !== "kvwn" || configured === null || hour >= configured) return "observed"
  return hour === hourOf(configured) ? "cutover_hour" : "before_cutover"
}

export async function readApps(db: SqlDatabase, now: number, slug?: string): Promise<AppSummary[]> {
  const params = slug === undefined ? [] : [slug]
  const [apps, environments, rows] = await Promise.all([
    db
      .prepare(
        `SELECT slug, name FROM apps ${slug === undefined ? "" : "WHERE slug = ?"} ORDER BY slug`,
      )
      .bind(...params)
      .all<AppRow>(),
    db
      .prepare(`SELECT app_slug, environment FROM app_environments
                ${slug === undefined ? "" : "WHERE app_slug = ?"} ORDER BY environment`)
      .bind(...params)
      .all<{ app_slug: string; environment: string }>(),
    db
      .prepare(`
      SELECT p.app_slug, p.id, p.slug, p.name, p.platform, a.environment,
        COALESCE(e.events_per_day, p.events_per_day) AS events_per_day,
        COALESCE(e.destination, 'unknown') AS destination, e.configured_at,
        CASE WHEN a.environment = 'production' THEN p.paused_until ELSE e.paused_until END AS paused_until,
        (SELECT COUNT(*) FROM dsn_keys k WHERE k.project_id = p.id
          AND k.environment = a.environment AND k.active = 1) AS active_keys,
        COALESCE((SELECT SUM(u.quantity) FROM usage_by_environment u WHERE u.project_id = p.id
          AND u.environment = a.environment AND u.hour >= ?
          AND u.category = 'error' AND u.outcome = 'accepted'), 0) AS accepted_today,
        (SELECT MAX(u.hour) FROM usage_by_environment u WHERE u.project_id = p.id
          AND u.environment = a.environment AND u.category IN ('error', 'session')
          AND u.outcome = 'accepted') AS last_report_hour
      FROM projects p
      JOIN app_environments a ON a.app_slug = p.app_slug
      LEFT JOIN project_environments e ON e.project_id = p.id AND e.environment = a.environment
      ${slug === undefined ? "" : "WHERE p.app_slug = ?"}
      ORDER BY p.id, a.environment
    `)
      .bind(dayOf(now), ...params)
      .all<ServiceRow>(),
  ])

  type Service = Omit<AppSummary["services"][number], "environments"> & {
    environments: ServiceEnvironment[]
  }
  const services = new Map<number, Service>()
  const servicesByApp = new Map<string, Service[]>()
  for (const row of rows.results) {
    let service = services.get(row.id)
    if (!service) {
      service = {
        id: row.id,
        slug: row.slug,
        name: row.name,
        platform: row.platform,
        environments: [],
      }
      services.set(row.id, service)
      const appServices = servicesByApp.get(row.app_slug) ?? []
      appServices.push(service)
      servicesByApp.set(row.app_slug, appServices)
    }
    service.environments.push({
      environment: row.environment,
      eventsPerDay: row.events_per_day ?? DEFAULT_LIMITS.eventsPerDay,
      pausedUntil: row.paused_until !== null && row.paused_until > now ? row.paused_until : null,
      activeKeys: row.active_keys,
      acceptedToday: row.accepted_today,
      lastReportHour: row.last_report_hour,
      reportState: reportState(row),
      destination: row.destination,
      configuredAt: row.configured_at,
    })
  }
  return apps.results.map((app) => ({
    ...app,
    environments: environments.results
      .filter((e) => e.app_slug === app.slug)
      .map((e) => e.environment),
    services: servicesByApp.get(app.slug) ?? [],
  }))
}

export async function recordDestination(
  db: SqlDatabase,
  projectId: number,
  environment: string,
  destination: ServiceEnvironment["destination"],
  now: number,
): Promise<boolean> {
  const row = await db
    .prepare(`
    UPDATE project_environments SET destination = ?, configured_at = ?
    WHERE project_id = ? AND environment = ?
    RETURNING project_id
  `)
    .bind(destination, destination === "unknown" ? null : now, projectId, environment)
    .first()
  return row !== null
}

export async function addApp(
  db: SqlDatabase,
  slug: string,
  name: string,
  now: number,
): Promise<boolean> {
  const row = await db
    .prepare(
      "INSERT INTO apps (slug, name, created_at) VALUES (?, ?, ?) ON CONFLICT (slug) DO NOTHING RETURNING slug",
    )
    .bind(slug, name, now)
    .first<AppRow>()
  return row !== null
}

export async function attachService(
  db: SqlDatabase,
  project: { id: number; app_slug: string },
  app: string,
): Promise<void> {
  await db.batch([
    db
      .prepare(`
      INSERT OR IGNORE INTO app_environments (app_slug, environment)
      SELECT ?, environment FROM project_environments WHERE project_id = ?
    `)
      .bind(app, project.id),
    db.prepare("UPDATE projects SET app_slug = ? WHERE id = ?").bind(app, project.id),
    db
      .prepare(`
      DELETE FROM apps WHERE slug = ? AND inferred = 1 AND NOT EXISTS (
        SELECT 1 FROM projects WHERE projects.app_slug = apps.slug
      )
    `)
      .bind(project.app_slug),
  ])
}

interface KeyRow {
  public_key: string
  project_id: number
  environment: string
  label: string
  active: number
}

export function projectKey(host: string, row: KeyRow): ProjectKey {
  return {
    publicKey: row.public_key,
    environment: row.environment,
    label: row.label,
    active: row.active !== 0,
    dsn: `https://${row.public_key}@${host}/${row.project_id}`,
  }
}

export async function readKeys(
  db: SqlDatabase,
  host: string,
  projectId: number,
): Promise<ProjectKey[]> {
  const rows = await db
    .prepare(
      "SELECT * FROM dsn_keys WHERE project_id = ? ORDER BY environment, created_at, public_key",
    )
    .bind(projectId)
    .all<KeyRow>()
  return rows.results.map((row) => projectKey(host, row))
}

export async function addKey(
  db: SqlDatabase,
  key: KeyRow,
  now: number,
  eventsPerDay: number | null,
): Promise<void> {
  const { project_id: projectId, public_key: publicKey, environment, label } = key
  await db.batch([
    db
      .prepare(`
      INSERT OR IGNORE INTO app_environments (app_slug, environment)
      SELECT app_slug, ? FROM projects WHERE id = ?
    `)
      .bind(environment, projectId),
    db
      .prepare(`
      INSERT INTO project_environments (project_id, environment, events_per_day) VALUES (?, ?, ?)
      ON CONFLICT (project_id, environment) DO UPDATE SET
        events_per_day = COALESCE(excluded.events_per_day, events_per_day)
    `)
      .bind(projectId, environment, eventsPerDay),
    environment === PRODUCTION
      ? db
          .prepare(
            "INSERT INTO project_keys (public_key, project_id, label, created_at) VALUES (?, ?, ?, ?)",
          )
          .bind(publicKey, projectId, label, now)
      : db
          .prepare(`
          INSERT INTO project_environment_keys (public_key, project_id, environment, label, created_at)
          VALUES (?, ?, ?, ?, ?)
        `)
          .bind(publicKey, projectId, environment, label, now),
  ])
}

export async function revokeKey(
  db: SqlDatabase,
  key: ProjectKey,
  projectId: number,
): Promise<void> {
  const table = key.environment === PRODUCTION ? "project_keys" : "project_environment_keys"
  await db
    .prepare(`UPDATE ${table} SET active = 0 WHERE public_key = ? AND project_id = ?`)
    .bind(key.publicKey, projectId)
    .run()
}
