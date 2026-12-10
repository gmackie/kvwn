/**
 * Project settings, read by DSN key.
 *
 * Every ingest request needs them, so they are kept in memory for a short time. A changed limit
 * or a revoked key therefore takes up to `CACHE_MS` to reach every Cloudflare location, which is
 * the price of not reading D1 on every request.
 */

import type { SqlDatabase } from "./env.ts"
import { DEFAULT_RAW_RETENTION_DAYS } from "./environment-policy.ts"
import { DEFAULT_LIMITS, type ProjectLimits } from "./limits.ts"

export const PRODUCTION = "production"

export interface Project {
  readonly id: number
  readonly slug: string
  readonly environment: string
  readonly limits: ProjectLimits
  readonly dropTransactions: boolean
  readonly keepUserFields: ReadonlyArray<string>
  readonly rawRetentionDays: number
  /** This environment hit its daily cap; errors are refused until this time. */
  readonly pausedUntil: number
  readonly keyActive: boolean
  /** Origins a browser may send from with this key. Undefined allows any. */
  readonly allowedOrigins: ReadonlyArray<string> | undefined
}

interface Row {
  id: number
  slug: string
  environment: string
  events_per_minute: number | null
  issue_events_per_minute: number | null
  events_per_day: number | null
  raw_per_issue_per_hour: number | null
  drop_transactions: number
  keep_user_fields: string | null
  raw_retention_days: number | null
  paused_until: number | null
  active?: number
  allowed_origins?: string | null
}

const COLUMNS = `
  p.id, p.slug, e.environment, p.events_per_minute, p.issue_events_per_minute,
  COALESCE(e.events_per_day, p.events_per_day) AS events_per_day,
  p.raw_per_issue_per_hour, p.drop_transactions, p.keep_user_fields,
  a.raw_retention_days,
  CASE WHEN e.environment = 'production' THEN p.paused_until ELSE e.paused_until END AS paused_until
`

function stringList(json: string | null | undefined): string[] | undefined {
  if (!json) return undefined
  try {
    const value: unknown = JSON.parse(json)
    return Array.isArray(value)
      ? value.filter((v): v is string => typeof v === "string")
      : undefined
  } catch {
    return undefined
  }
}

const positive = (value: number | null, fallback: number): number =>
  typeof value === "number" && value > 0 ? value : fallback

function projectOf(row: Row): Project {
  return {
    id: row.id,
    slug: row.slug,
    environment: row.environment,
    limits: {
      eventsPerMinute: positive(row.events_per_minute, DEFAULT_LIMITS.eventsPerMinute),
      issueEventsPerMinute: positive(
        row.issue_events_per_minute,
        DEFAULT_LIMITS.issueEventsPerMinute,
      ),
      eventsPerDay: positive(row.events_per_day, DEFAULT_LIMITS.eventsPerDay),
      rawPerIssuePerHour: positive(row.raw_per_issue_per_hour, DEFAULT_LIMITS.rawPerIssuePerHour),
    },
    dropTransactions: row.drop_transactions !== 0,
    keepUserFields: stringList(row.keep_user_fields) ?? [],
    rawRetentionDays: row.raw_retention_days ?? DEFAULT_RAW_RETENTION_DAYS,
    pausedUntil: row.paused_until ?? 0,
    keyActive: row.active === undefined ? true : row.active !== 0,
    allowedOrigins: stringList(row.allowed_origins),
  }
}

export const CACHE_MS = 30_000

interface Cached {
  readonly project: Project | undefined
  readonly expires: number
}
const byKey = new Map<string, Cached>()

/** The project a DSN key belongs to, or undefined for a key kvwn has never issued. */
export async function projectForKey(
  db: SqlDatabase,
  publicKey: string,
  now: number,
): Promise<Project | undefined> {
  const hit = byKey.get(publicKey)
  if (hit && hit.expires > now) return hit.project
  const row = await db
    .prepare(
      `SELECT ${COLUMNS}, k.active, k.allowed_origins
       FROM dsn_keys k
       JOIN projects p ON p.id = k.project_id
       JOIN project_environments e ON e.project_id = p.id AND e.environment = k.environment
       LEFT JOIN app_environments a ON a.app_slug = p.app_slug AND a.environment = e.environment
       WHERE k.public_key = ?`,
    )
    .bind(publicKey)
    .first<Row>()
  const project = row ? projectOf(row) : undefined
  // Unknown keys are remembered too, so a stream of junk does not become a stream of queries.
  if (byKey.size > 5000) byKey.clear()
  byKey.set(publicKey, { project, expires: now + CACHE_MS })
  return project
}

/** Uncached for the consumer, which must see a pause it has just set. */
export async function projectForEnvironment(
  db: SqlDatabase,
  id: number,
  environment: string,
): Promise<Project | undefined> {
  const row = await db
    .prepare(`SELECT ${COLUMNS}
              FROM projects p JOIN project_environments e ON e.project_id = p.id
              LEFT JOIN app_environments a ON a.app_slug = p.app_slug AND a.environment = e.environment
              WHERE p.id = ? AND e.environment = ?`)
    .bind(id, environment)
    .first<Row>()
  return row ? projectOf(row) : undefined
}

/** For tests, and for anything that changes a project and wants the change seen at once. */
export function forgetProjects(): void {
  byKey.clear()
}
