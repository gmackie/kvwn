/**
 * The station's API: what the CLI, the web UI and agents read and change.
 *
 * Every route needs a bearer token. Tokens have a scope: `read` can look, `write` can also
 * change an issue's status, `admin` can also create projects and tokens. Errors are JSON,
 * `{ error, hint? }`, and say what to do next where there is something to do.
 */

import { BodyError, isRecord, normalizeEvent, readBody, sha256Hex } from "@kvwn/intake"
import type {
  ApiError,
  AppSummary,
  EventDetail,
  EventRef,
  IssueDetail,
  IssuePage,
  IssueState,
  IssueSummary,
  ProjectSummary,
  Scope,
  TokenInfo,
  UsageRow,
} from "./api-types.ts"
import {
  addApp,
  addKey,
  attachService,
  projectKey,
  readApps,
  readKeys,
  recordDestination,
  revokeKey,
} from "./catalogue.ts"
import type { Env, WaitUntil } from "./env.ts"
import { DEFAULT_RAW_RETENTION_DAYS, readEnvironmentPolicy, setEnvironmentPolicy } from "./environment-policy.ts"
import { gunzipJson } from "./gzip.ts"
import { draftIncidentReview, incidentTimings, listIncidents, openIncident, readIncident, updateIncident } from "./incidents.ts"
import { listInsights, objectives } from "./insights.ts"
import { checkIn, listJobs, readJob, registerJob, setJobEnabled } from "./jobs.ts"
import { DAY_MS, DEFAULT_LIMITS, HOUR_MS, dayOf } from "./limits.ts"
import { addMonitor, listMonitors, monitorUrl, readMonitor } from "./monitoring.ts"
import { forgetProjects } from "./projects.ts"
import { bindResourceMetrics, listResourceMetrics } from "./resource-metrics.ts"
import { getRunbook, setRunbook } from "./runbooks.ts"
import { CHANGE_KINDS, listChanges, listReleases, recordChange } from "./releases.ts"
import { listSourceMaps, MAX_SOURCE_MAP_BYTES, storeSourceMap, symbolicate } from "./source-maps.ts"
import { bindWorkerMetrics, listWorkerMetrics } from "./worker-metrics.ts"

export const STATION_VERSION = "0.3.1"

export class HttpError extends Error {
  readonly status: number
  readonly hint: string | undefined
  constructor(status: number, message: string, hint?: string) {
    super(message)
    this.status = status
    this.hint = hint
  }
}

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  })

const RANK: Readonly<Record<Scope, number>> = { upload: 0, read: 1, write: 2, admin: 3 }
const isScope = (value: unknown): value is Scope =>
  value === "read" || value === "write" || value === "upload" || value === "admin"

/** Compares every character whatever the result, so timing says nothing about the token. */
function sameText(a: string, b: string): boolean {
  let diff = a.length ^ b.length
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i % (b.length || 1))
  return diff === 0
}

async function authenticate(
  request: Request,
  env: Env,
  ctx: WaitUntil,
  now: number,
): Promise<{ scope: Scope; actor: string }> {
  const header = request.headers.get("authorization") ?? ""
  const token = /^Bearer\s+(\S+)$/i.exec(header)?.[1]
  if (!token) {
    throw new HttpError(401, "no token", "Send `Authorization: Bearer <token>`.")
  }
  const hash = await sha256Hex(token)
  if (env.ADMIN_TOKEN && sameText(hash, await sha256Hex(env.ADMIN_TOKEN)))
    return { scope: "admin", actor: "station admin" }
  const row = await env.DB.prepare(
    "SELECT scope, name, last_used_at FROM api_tokens WHERE hash = ? AND revoked_at IS NULL",
  )
    .bind(hash)
    .first<{ scope: string; name: string; last_used_at: number | null }>()
  if (!row || !isScope(row.scope)) throw new HttpError(401, "this token is not valid")
  // Record use at most once an hour, so reading does not turn into a write per request.
  if ((row.last_used_at ?? 0) < now - HOUR_MS) {
    ctx.waitUntil(
      env.DB.prepare("UPDATE api_tokens SET last_used_at = ? WHERE hash = ?")
        .bind(now, hash)
        .run()
        .catch(() => undefined),
    )
  }
  return { scope: row.scope, actor: `${row.name} (${hash.slice(0, 12)})` }
}

export async function scopeOf(request: Request, env: Env, ctx: WaitUntil, now: number) {
  return (await authenticate(request, env, ctx, now)).scope
}

function need(scope: Scope, wanted: Exclude<Scope, "upload">): void {
  if (RANK[scope] < RANK[wanted]) {
    throw new HttpError(403, `this needs a token with ${wanted} scope`, `Yours has ${scope} scope.`)
  }
}

async function bodyOf(request: Request): Promise<Record<string, unknown>> {
  let value: unknown
  try {
    value = JSON.parse(await request.text())
  } catch {
    throw new HttpError(400, "the request body is not JSON")
  }
  if (!isRecord(value)) throw new HttpError(400, "the request body is not a JSON object")
  return value
}

const randomHex = (bytes: number): string =>
  Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("")

// ── projects ───────────────────────────────────────────────────────────────────────────────

interface ProjectRow {
  id: number
  slug: string
  name: string
  platform: string | null
  created_at: number
  events_per_minute: number | null
  issue_events_per_minute: number | null
  events_per_day: number | null
  raw_per_issue_per_hour: number | null
  drop_transactions: number
  paused_until: number | null
}

async function projects(env: Env, host: string, now: number): Promise<ProjectSummary[]> {
  const [rows, keys, today] = await Promise.all([
    env.DB.prepare(`
      SELECT p.id, p.slug, p.name, p.platform, p.created_at, p.events_per_minute,
        p.issue_events_per_minute, COALESCE(e.events_per_day, p.events_per_day) AS events_per_day,
        p.raw_per_issue_per_hour, p.drop_transactions, p.paused_until
      FROM projects p JOIN project_environments e ON e.project_id = p.id AND e.environment = 'production'
      ORDER BY p.id
    `).all<ProjectRow>(),
    env.DB.prepare(
      "SELECT public_key, project_id, 'production' AS environment, label, active FROM project_keys ORDER BY created_at",
    ).all<Parameters<typeof projectKey>[1]>(),
    env.DB.prepare(
      "SELECT project_id, outcome, SUM(quantity) AS n FROM usage_hourly WHERE hour >= ? AND category = 'error' GROUP BY project_id, outcome",
    )
      .bind(dayOf(now))
      .all<{ project_id: number; outcome: string; n: number }>(),
  ])
  const count = (id: number, outcome: string): number =>
    today.results.find((r) => r.project_id === id && r.outcome === outcome)?.n ?? 0
  return rows.results.map((p) => ({
    id: p.id,
    slug: p.slug,
    name: p.name,
    platform: p.platform,
    createdAt: p.created_at,
    limits: {
      eventsPerMinute: p.events_per_minute ?? DEFAULT_LIMITS.eventsPerMinute,
      issueEventsPerMinute: p.issue_events_per_minute ?? DEFAULT_LIMITS.issueEventsPerMinute,
      eventsPerDay: p.events_per_day ?? DEFAULT_LIMITS.eventsPerDay,
      rawPerIssuePerHour: p.raw_per_issue_per_hour ?? DEFAULT_LIMITS.rawPerIssuePerHour,
    },
    dropTransactions: p.drop_transactions !== 0,
    pausedUntil: p.paused_until !== null && p.paused_until > now ? p.paused_until : null,
    keys: keys.results.filter((k) => k.project_id === p.id).map((k) => projectKey(host, k)),
    today: {
      accepted: count(p.id, "accepted"),
      rateLimited: count(p.id, "rate_limited"),
      overQuota: count(p.id, "over_quota"),
    },
  }))
}

const SLUG = /^[a-z0-9][a-z0-9-]{1,48}[a-z0-9]$/

function validSlug(input: unknown, field: string): string {
  if (typeof input !== "string" || !SLUG.test(input)) {
    throw new HttpError(400, `${field} must be 3 to 50 lower-case letters, digits or hyphens`)
  }
  return input
}

async function appSummary(env: Env, slug: string, now: number): Promise<AppSummary> {
  const [app] = await readApps(env.DB, now, slug)
  if (!app) throw new HttpError(404, `no app called ${slug}`, "List them with GET /v1/apps.")
  return app
}

async function requireApp(env: Env, slug: string): Promise<void> {
  const exists = await env.DB.prepare("SELECT 1 FROM apps WHERE slug = ?").bind(slug).first()
  if (!exists) throw new HttpError(404, `no app called ${slug}`, "List them with GET /v1/apps.")
}

async function createApp(
  env: Env,
  input: Record<string, unknown>,
  now: number,
): Promise<AppSummary> {
  const slug = validSlug(input.slug, "slug")
  const name = (typeof input.name === "string" && input.name.trim()) || slug
  if (!(await addApp(env.DB, slug, name.slice(0, 80), now))) {
    throw new HttpError(409, `an app called ${slug} already exists`)
  }
  return appSummary(env, slug, now)
}

async function createProject(
  env: Env,
  host: string,
  input: Record<string, unknown>,
  now: number,
): Promise<ProjectSummary> {
  const slug = validSlug(input.slug, "slug")
  const name = typeof input.name === "string" && input.name.trim() ? input.name.trim() : slug
  const platform = typeof input.platform === "string" ? input.platform.slice(0, 40) : null
  const app = input.app === undefined ? null : validSlug(input.app, "app")
  if (app) await requireApp(env, app)
  try {
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO projects (slug, name, platform, created_at, app_slug) VALUES (?, ?, ?, ?, ?)",
      ).bind(slug, name.slice(0, 80), platform, now, app),
      env.DB.prepare(
        "INSERT INTO project_keys (public_key, project_id, created_at) SELECT ?, id, ? FROM projects WHERE slug = ?",
      ).bind(randomHex(16), now, slug),
    ])
  } catch (error) {
    if (await env.DB.prepare("SELECT 1 FROM projects WHERE slug = ?").bind(slug).first()) {
      throw new HttpError(409, `a project called ${slug} already exists`)
    }
    throw error
  }
  forgetProjects()
  const created = (await projects(env, host, now)).find((p) => p.slug === slug)
  if (!created) throw new HttpError(500, "the project was not created")
  return created
}

/** A project named by its number or its slug. */
interface ProjectRef {
  id: number
  slug: string
  app_slug: string
}

async function projectId(env: Env, ref: string): Promise<ProjectRef> {
  const row = /^\d+$/.test(ref)
    ? await env.DB.prepare("SELECT id, slug, app_slug FROM projects WHERE id = ?")
        .bind(Number(ref))
        .first<ProjectRef>()
    : await env.DB.prepare("SELECT id, slug, app_slug FROM projects WHERE slug = ?")
        .bind(ref)
        .first<ProjectRef>()
  if (!row) {
    throw new HttpError(404, `no project called ${ref}`, "List them with GET /v1/projects.")
  }
  return row
}

async function createKey(
  env: Env,
  host: string,
  projectId: number,
  input: Record<string, unknown>,
  now: number,
) {
  const environment = validSlug(input.environment, "environment")
  const label = (typeof input.label === "string" && input.label.trim()) || "default"
  const cap = input.eventsPerDay
  if (cap !== undefined && (typeof cap !== "number" || !Number.isSafeInteger(cap) || cap < 1)) {
    throw new HttpError(400, "eventsPerDay must be a positive integer")
  }
  const key = {
    public_key: randomHex(16),
    project_id: projectId,
    environment,
    label: label.slice(0, 80),
    active: 1,
  }
  await addKey(env.DB, key, now, typeof cap === "number" ? cap : null)
  forgetProjects()
  return projectKey(host, key)
}

// ── issues ─────────────────────────────────────────────────────────────────────────────────

interface IssueRow {
  project_id: number
  slug: string
  id: string
  status: string
  title: string
  type: string
  value: string
  culprit: string | null
  level: string
  platform: string
  handled: number | null
  first_seen: number
  last_seen: number
  events: number
  first_release: string | null
  last_release: string | null
  resolved_at: number | null
  regressed_at: number | null
  regressions: number
}

/** An issue is "new" for its first day, unless it has already come back from being resolved. */
export function issueState(
  row: Pick<IssueRow, "status" | "regressed_at" | "first_seen">,
  now: number,
): IssueState {
  if (row.status === "resolved") return "resolved"
  if (row.status === "ignored") return "ignored"
  if (row.regressed_at !== null) return "regressed"
  return row.first_seen > now - DAY_MS ? "new" : "ongoing"
}

const summary = (row: IssueRow, now: number): IssueSummary => ({
  projectId: row.project_id,
  project: row.slug,
  id: row.id,
  state: issueState(row, now),
  title: row.title,
  culprit: row.culprit,
  level: row.level,
  platform: row.platform,
  handled: row.handled === null ? null : row.handled !== 0,
  events: row.events,
  firstSeen: row.first_seen,
  lastSeen: row.last_seen,
  firstRelease: row.first_release,
  lastRelease: row.last_release,
  regressions: row.regressions,
})

const ISSUE_COLUMNS =
  "i.project_id, p.slug, i.id, i.status, i.title, i.type, i.value, i.culprit, i.level, i.platform, i.handled, i.first_seen, i.last_seen, i.events, i.first_release, i.last_release, i.resolved_at, i.regressed_at, i.regressions"

export async function listIssues(
  env: Env,
  query: URLSearchParams,
  now: number,
): Promise<IssuePage> {
  const where: string[] = []
  const params: unknown[] = []
  const environment = query.get("environment")
  const join = environment
    ? "JOIN issue_environments e ON e.project_id = i.project_id AND e.issue_id = i.id AND e.environment = ?"
    : ""
  const sightings = environment ? "e" : "i"
  const lastSeen = `${sightings}.last_seen`
  if (environment) params.push(environment)
  const app = query.get("app")
  if (app) {
    where.push("p.app_slug = ?")
    params.push(app)
  }
  const project = query.get("project")
  if (project) {
    where.push("i.project_id = ?")
    params.push((await projectId(env, project)).id)
  }
  const status = query.get("status") ?? "unresolved"
  if (status !== "all") {
    if (status !== "unresolved" && status !== "resolved" && status !== "ignored") {
      throw new HttpError(400, "status must be unresolved, resolved, ignored or all")
    }
    where.push("i.status = ?")
    params.push(status)
  }
  const search = query.get("query")
  if (search) {
    // D1 caps LIKE patterns at 50 bytes. Match the literal substring directly.
    where.push("instr(lower(i.title), lower(?)) > 0")
    params.push(search)
  }
  // The same fingerprint and timestamp can occur in more than one service.
  // Older clients may still pass a cursor without the service's ID.
  const before = /^(\d+):([0-9a-f]{1,32})(?::(\d+))?$/.exec(query.get("before") ?? "")
  if (before) {
    if (before[3]) {
      where.push(`(${lastSeen}, i.id, i.project_id) < (?, ?, ?)`)
      params.push(Number(before[1]), before[2], Number(before[3]))
    } else {
      where.push(`(${lastSeen}, i.id) < (?, ?)`)
      params.push(Number(before[1]), before[2])
    }
  }
  const limit = Math.min(100, Math.max(1, Math.trunc(Number(query.get("limit"))) || 25))
  const rows = await env.DB.prepare(
    `SELECT ${ISSUE_COLUMNS.replace("i.first_seen, i.last_seen, i.events", `${sightings}.first_seen, ${lastSeen}, ${sightings}.events`)}
     FROM issues i JOIN projects p ON p.id = i.project_id ${join}
     ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
     ORDER BY ${lastSeen} DESC, i.id DESC, i.project_id DESC LIMIT ?`,
  )
    .bind(...params, limit + 1)
    .all<IssueRow>()
  const page = rows.results.slice(0, limit)
  const last = page.at(-1)
  return {
    issues: page.map((row) => summary(row, now)),
    ...(rows.results.length > limit && last
      ? { next: `${last.last_seen}:${last.id}:${last.project_id}` }
      : {}),
  }
}

async function issueRow(env: Env, project: number, id: string): Promise<IssueRow> {
  // A short id is enough when it is unambiguous, as with git commits.
  if (!/^[0-9a-f]{6,16}$/.test(id))
    throw new HttpError(400, "an issue id is 6 to 16 hex characters")
  const rows = await env.DB.prepare(
    `SELECT ${ISSUE_COLUMNS} FROM issues i JOIN projects p ON p.id = i.project_id WHERE i.project_id = ? AND i.id LIKE ? LIMIT 2`,
  )
    .bind(project, `${id}%`)
    .all<IssueRow>()
  const [row, another] = rows.results
  if (!row) throw new HttpError(404, `no issue ${id} in this project`)
  if (another) throw new HttpError(409, `${id} matches more than one issue`, "Give more of the id.")
  return row
}

export async function readIssue(
  env: Env,
  project: number,
  id: string,
  now: number,
): Promise<IssueDetail> {
  return issueDetail(env, await issueRow(env, project, id), now)
}

const eventRef = (r: {
  event_id: string
  timestamp: number
  level: string
  release: string | null
  environment: string | null
  title: string
}): EventRef => ({
  eventId: r.event_id,
  timestamp: r.timestamp,
  level: r.level,
  release: r.release,
  environment: r.environment,
  title: r.title,
})

async function issueDetail(env: Env, row: IssueRow, now: number): Promise<IssueDetail> {
  const [hourly, tags, events, environments] = await Promise.all([
    env.DB.prepare(
      "SELECT hour, events FROM issue_hourly WHERE project_id = ? AND issue_id = ? AND hour >= ? ORDER BY hour",
    )
      .bind(row.project_id, row.id, now - 14 * DAY_MS)
      .all<{ hour: number; events: number }>(),
    env.DB.prepare(
      "SELECT key, value, events FROM issue_tags WHERE project_id = ? AND issue_id = ? ORDER BY key, events DESC",
    )
      .bind(row.project_id, row.id)
      .all<{ key: string; value: string; events: number }>(),
    env.DB.prepare(`
      SELECT e.event_id, e.timestamp, e.level, e.release, e.environment, e.title
      FROM events e JOIN projects p ON p.id = e.project_id
      LEFT JOIN app_environments a ON a.app_slug = p.app_slug AND a.environment = COALESCE(e.environment, 'production')
      WHERE e.project_id = ? AND e.issue_id = ?
        AND e.received_at > ? - COALESCE(a.raw_retention_days, ${DEFAULT_RAW_RETENTION_DAYS}) * ?
      ORDER BY e.timestamp DESC LIMIT 20
    `)
      .bind(row.project_id, row.id, now, DAY_MS)
      .all<Parameters<typeof eventRef>[0]>(),
    env.DB.prepare(`
      SELECT environment, first_seen AS firstSeen, last_seen AS lastSeen, events
      FROM issue_environments WHERE project_id = ? AND issue_id = ? ORDER BY environment
    `)
      .bind(row.project_id, row.id)
      .all<IssueDetail["environments"][number]>(),
  ])
  const byKey: Record<string, Array<{ value: string; events: number }>> = {}
  for (const tag of tags.results) {
    const list = (byKey[tag.key] ??= [])
    if (list.length < 10) list.push({ value: tag.value, events: tag.events })
  }
  return {
    ...summary(row, now),
    type: row.type,
    value: row.value,
    resolvedAt: row.resolved_at,
    regressedAt: row.regressed_at,
    environments: environments.results,
    hourly: hourly.results,
    tags: byKey,
    recentEvents: events.results.map(eventRef),
  }
}

async function setStatus(
  env: Env,
  row: IssueRow,
  input: Record<string, unknown>,
  now: number,
): Promise<void> {
  const where = "WHERE project_id = ? AND id = ?"
  const statement =
    input.status === "resolved"
      ? // Resolving clears "regressed": if it comes back again, that is a new regression.
        env.DB.prepare(
          `UPDATE issues SET status = 'resolved', resolved_at = ?, regressed_at = NULL ${where}`,
        ).bind(now, row.project_id, row.id)
      : input.status === "ignored"
        ? env.DB.prepare(`UPDATE issues SET status = 'ignored' ${where}`).bind(
            row.project_id,
            row.id,
          )
        : input.status === "unresolved"
          ? env.DB.prepare(
              `UPDATE issues SET status = 'unresolved', resolved_at = NULL ${where}`,
            ).bind(row.project_id, row.id)
          : undefined
  if (!statement) throw new HttpError(400, "status must be resolved, ignored or unresolved")
  await statement.run()
}

// ── events, usage, tokens ──────────────────────────────────────────────────────────────────

export async function eventDetail(env: Env, project: number, id: string, now: number): Promise<EventDetail> {
  if (!/^[0-9a-f]{8,32}$/.test(id)) throw new HttpError(400, "an event id is hex characters")
  const row = await env.DB.prepare(`
    SELECT e.event_id, e.issue_id, e.timestamp, e.received_at, e.level, e.release, e.environment, e.title, e.object_key,
      COALESCE(a.raw_retention_days, ${DEFAULT_RAW_RETENTION_DAYS}) AS rawRetentionDays
    FROM events e JOIN projects p ON p.id = e.project_id
    LEFT JOIN app_environments a ON a.app_slug = p.app_slug AND a.environment = COALESCE(e.environment, 'production')
    WHERE e.project_id = ? AND e.event_id LIKE ? LIMIT 1
  `)
    .bind(project, `${id}%`)
    .first<
      Parameters<typeof eventRef>[0] & { issue_id: string; received_at: number; object_key: string; rawRetentionDays: number }
    >()
  if (!row) {
    throw new HttpError(
      404,
      `no stored event ${id}`,
      "KVWN keeps a sample of each issue's events for the configured retention period.",
    )
  }
  if (row.received_at <= now - row.rawRetentionDays * DAY_MS)
    throw new HttpError(404, "this event's raw copy has expired")
  const object = await env.EVENTS.get(row.object_key)
  if (!object) throw new HttpError(404, "this event's raw copy has expired")
  const event = await gunzipJson(new Uint8Array(await object.arrayBuffer()))
  const raw = isRecord(event) ? event : {}
  const frames = await symbolicate(env, project, row.environment ?? "production", row.release, raw)
    .catch(() => [])
  return {
    ...eventRef(row),
    projectId: project,
    issueId: row.issue_id,
    receivedAt: row.received_at,
    event: raw,
    ...(frames.length ? { symbolicatedFrames: frames } : {}),
  }
}

export async function incidentBundle(env: Env, id: number, now: number) {
  const incident = await readIncident(env.DB, id)
  if (!incident) throw new HttpError(404, "incident not found")
  const from = incident.openedAt - HOUR_MS
  const to = incident.resolvedAt ?? now
  const workerMetrics = await listWorkerMetrics(env.DB, to, incident.app, incident.environment,
    Math.min(90, Math.ceil((to - from) / DAY_MS)), 200)
  const stacks = []
  for (const issue of incident.issues.slice(0, 5)) {
    const sample = await env.DB.prepare(`
      SELECT event_id AS id FROM events WHERE project_id = ? AND issue_id = ?
        AND COALESCE(environment, 'production') = ? AND received_at BETWEEN ? AND ?
      ORDER BY timestamp DESC, event_id DESC LIMIT 1
    `).bind(issue.projectId, issue.id, incident.environment, from, to).first<{ id: string }>()
    if (!sample) continue
    let event
    try {
      event = await eventDetail(env, issue.projectId, sample.id, now)
    } catch (error) {
      if (error instanceof HttpError && error.status === 404) continue
      throw error
    }
    const raw = normalizeEvent(event.event, { now: event.receivedAt })
    const frames = raw.exceptions.slice(0, 3).flatMap((exception) => exception.frames.slice(0, 20).map((frame) => ({
      filename: frame.file ?? frame.module ?? frame.package ?? null,
      function: frame.fn ?? null,
      line: frame.line ?? null,
      column: frame.column ?? null,
      instructionAddress: frame.instructionAddr ?? null,
    })))
    stacks.push({
      issueId: issue.id, projectId: issue.projectId, eventId: event.eventId, release: event.release,
      timestamp: event.timestamp, frames, originalFrames: event.symbolicatedFrames ?? [],
    })
  }
  return {
    incident,
    timings: incidentTimings(incident),
    from,
    to,
    stacks,
    workerHours: workerMetrics.hourly.filter((row) => row.hour + HOUR_MS > from),
  }
}

export async function usage(env: Env, query: URLSearchParams, now: number): Promise<UsageRow[]> {
  const days = Math.min(90, Math.max(1, Number(query.get("days")) || 7))
  const project = query.get("project")
  const id = project ? (await projectId(env, project)).id : undefined
  const environment = query.get("environment")
  const rows = await env.DB.prepare(
    `SELECT project_id, (hour / ${DAY_MS}) * ${DAY_MS} AS day, category, outcome, SUM(quantity) AS quantity
     FROM usage_by_environment WHERE hour >= ? ${id === undefined ? "" : "AND project_id = ?"}
     ${environment === null ? "" : "AND environment = ?"}
     GROUP BY project_id, day, category, outcome ORDER BY day DESC, project_id, category, outcome`,
  )
    .bind(
      dayOf(now) - (days - 1) * DAY_MS,
      ...(id === undefined ? [] : [id]),
      ...(environment === null ? [] : [environment]),
    )
    .all<{ project_id: number; day: number; category: string; outcome: string; quantity: number }>()
  return rows.results.map((r) => ({
    projectId: r.project_id,
    day: r.day,
    category: r.category,
    outcome: r.outcome,
    quantity: r.quantity,
  }))
}

interface TokenRow {
  hash: string
  name: string
  scope: string
  created_at: number
  last_used_at: number | null
  revoked_at: number | null
}

const tokenInfo = (r: TokenRow): TokenInfo => ({
  id: r.hash.slice(0, 12),
  name: r.name,
  scope: isScope(r.scope) ? r.scope : "read",
  createdAt: r.created_at,
  lastUsedAt: r.last_used_at,
  revokedAt: r.revoked_at,
})

async function createToken(env: Env, input: Record<string, unknown>, now: number) {
  const name = typeof input.name === "string" ? input.name.trim().slice(0, 80) : ""
  if (!name) throw new HttpError(400, "a token needs a name", "Say what it is for: `ci`, `laptop`.")
  if (!isScope(input.scope)) throw new HttpError(400, "scope must be read, write, upload or admin")
  const token = `kvwn_${input.scope}_${randomHex(24)}`
  const hash = await sha256Hex(token)
  await env.DB.prepare("INSERT INTO api_tokens (hash, name, scope, created_at) VALUES (?, ?, ?, ?)")
    .bind(hash, name, input.scope, now)
    .run()
  // The only time the token itself is ever returned.
  return {
    token,
    ...tokenInfo({
      hash,
      name,
      scope: input.scope,
      created_at: now,
      last_used_at: null,
      revoked_at: null,
    }),
  }
}

// ── routing ────────────────────────────────────────────────────────────────────────────────

async function signalQuery(env: Env, query: URLSearchParams) {
  const project = query.get("project")
  return {
    app: query.get("app") || undefined,
    environment: query.get("environment") || undefined,
    project: project ? (await projectId(env, project)).id : undefined,
    days: Math.min(90, Math.max(1, Math.trunc(Number(query.get("days"))) || 30)),
    limit: Math.min(100, Math.max(1, Math.trunc(Number(query.get("limit"))) || 50)),
  }
}

function changeField(input: Record<string, unknown>, field: string, max: number): string {
  const value = input[field]
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value.length > max ||
    /\p{Cc}/u.test(value)
  ) {
    throw new HttpError(400, `${field} must be 1 to ${max} characters, without control characters`)
  }
  return value.trim()
}

async function postChange(env: Env, request: Request, now: number): Promise<Response> {
  const input = await bodyOf(request)
  const project = await projectId(env, changeField(input, "project", 50))
  const environment = validSlug(input.environment ?? "production", "environment")
  const exists = await env.DB.prepare(
    "SELECT 1 FROM app_environments WHERE app_slug = ? AND environment = ?",
  ).bind(project.app_slug, environment).first()
  if (!exists) throw new HttpError(404, `no environment called ${environment} for ${project.slug}`)
  const kind = CHANGE_KINDS.find((value) => value === input.kind)
  if (!kind) throw new HttpError(400, `kind must be ${CHANGE_KINDS.join(", ")}`)
  const occurredAt = input.occurredAt ?? now
  if (typeof occurredAt !== "number" || !Number.isSafeInteger(occurredAt) || occurredAt <= 0 ||
    occurredAt > now + HOUR_MS)
    throw new HttpError(400, "occurredAt must be a timestamp in milliseconds")
  const result = await recordChange(env.DB, {
    projectId: project.id,
    environment,
    release: changeField(input, "release", 200),
    kind,
    source: validSlug(input.source, "source"),
    externalId: changeField(input, "externalId", 160),
    occurredAt,
  })
  if (!result) throw new HttpError(409, "this source ID already names a different change")
  return json(result.change, result.created ? 201 : 200)
}

async function uploadSourceMap(
  env: Env,
  project: ProjectRef,
  request: Request,
  query: URLSearchParams,
  now: number,
): Promise<Response> {
  const environment = validSlug(query.get("environment") ?? "production", "environment")
  const release = changeField({ release: query.get("release") }, "release", 200)
  const path = changeField({ path: query.get("path") }, "path", 500)
  const exists = await env.DB.prepare(
    "SELECT 1 FROM app_environments WHERE app_slug = ? AND environment = ?",
  ).bind(project.app_slug, environment).first()
  if (!exists) throw new HttpError(404, `no environment called ${environment} for ${project.slug}`)
  let bytes: Uint8Array
  try {
    bytes = await readBody(request.body, request.headers.get("content-encoding"), {
      maxCompressed: MAX_SOURCE_MAP_BYTES,
      maxDecompressed: MAX_SOURCE_MAP_BYTES,
    })
  } catch (error) {
    if (error instanceof BodyError)
      throw new HttpError(error.reason === "too_large" ? 413 : 400, error.message)
    throw error
  }
  const file = await storeSourceMap(env, project.id, environment, release, path, bytes, now)
  if (!file) throw new HttpError(400, "body must be a version 3 source map and path must name a bundle")
  return json(file)
}

function jobMinutes(input: Record<string, unknown>, field: string, min: number, max: number) {
  const number = input[field]
  if (typeof number !== "number" || !Number.isSafeInteger(number) || number < min || number > max)
    throw new HttpError(400, `${field} must be an integer between ${min} and ${max}`)
  return number
}

async function route(request: Request, env: Env, ctx: WaitUntil, now: number): Promise<Response> {
  const url = new URL(request.url)
  const parts = url.pathname.split("/").filter((p) => p !== "")
  const [, resource, a, b, c] = parts
  const method = request.method
  const { scope, actor } = await authenticate(request, env, ctx, now)

  if (resource === "whoami" && method === "GET" && parts.length === 2) {
    return json({ scope, version: STATION_VERSION })
  }

  if (resource === "jobs" && a && b === "check-ins" && parts.length === 4 && method === "POST") {
    if (scope !== "upload") need(scope, "write")
    const input = await bodyOf(request)
    const runId = changeField(input, "runId", 160)
    const status = input.status
    if (status !== "running" && status !== "ok" && status !== "error")
      throw new HttpError(400, "status must be running, ok or error")
    const run = /^\d+$/.test(a) ? await checkIn(env.DB, Number(a), runId, status, now) : null
    if (!run) throw new HttpError(404, "scheduled job unavailable")
    if (run.status !== status && status !== "running")
      throw new HttpError(409, "this run already has a different outcome")
    return json(run)
  }
  if (resource === "changes" && method === "POST" && parts.length === 2) {
    if (scope !== "upload") need(scope, "write")
    return postChange(env, request, now)
  }
  if (resource === "projects" && a && b === "sourcemaps" && parts.length === 4) {
    if (method === "PUT") {
      if (scope !== "upload") need(scope, "admin")
      return uploadSourceMap(env, await projectId(env, a), request, url.searchParams, now)
    }
    if (method === "GET") {
      need(scope, "read")
      const project = await projectId(env, a)
      return json(await listSourceMaps(
        env, project.id, url.searchParams.get("environment"), url.searchParams.get("release"),
      ))
    }
  }
  need(scope, "read")
  if (resource === "platform-metrics" && parts.length === 2) {
    if (method === "GET") {
      const query = url.searchParams
      const kind = query.get("kind")
      if (kind !== null && kind !== "queue" && kind !== "d1")
        throw new HttpError(400, "kind must be queue or d1")
      const days = Math.min(90, Math.max(1, Math.trunc(Number(query.get("days"))) || 7))
      const limit = Math.min(500, Math.max(1, Math.trunc(Number(query.get("limit"))) || 200))
      return json(await listResourceMetrics(env.DB, {
        app: query.get("app"), environment: query.get("environment"), kind,
      }, now, days, limit))
    }
    if (method === "POST") {
      need(scope, "admin")
      const input = await bodyOf(request)
      const kind = input.kind
      if (kind !== "queue" && kind !== "d1") throw new HttpError(400, "kind must be queue or d1")
      const id = changeField(input, "id", 36).toLowerCase()
      const validId = kind === "queue" ? /^[0-9a-f]{32}$/ : /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
      if (!validId.test(id)) throw new HttpError(400, "id must be a Cloudflare resource ID")
      const name = changeField(input, "name", 100)
      const project = await projectId(env, changeField(input, "project", 50))
      const environment = validSlug(input.environment ?? "production", "environment")
      const binding = await bindResourceMetrics(env.DB, kind, id, name, project.id, environment)
      if (!binding) throw new HttpError(409, "resource already mapped or app environment is unavailable")
      return json({ kind, id, name, project: project.slug, app: project.app_slug, environment }, 201)
    }
  }
  if (resource === "worker-metrics") {
    if (parts.length === 2 && method === "GET") {
      const query = url.searchParams
      const days = Math.min(90, Math.max(1, Math.trunc(Number(query.get("days"))) || 7))
      return json(await listWorkerMetrics(env.DB, now, query.get("app"), query.get("environment"), days))
    }
    if (parts.length === 2 && method === "POST") {
      need(scope, "admin")
      const input = await bodyOf(request)
      const script = changeField(input, "script", 63)
      if (!/^[a-z0-9][a-z0-9_-]{0,62}$/.test(script))
        throw new HttpError(400, "script must be a Cloudflare Worker name")
      const project = await projectId(env, changeField(input, "project", 50))
      const environment = validSlug(input.environment ?? "production", "environment")
      const binding = await bindWorkerMetrics(env.DB, script, project.id, environment)
      if (!binding) throw new HttpError(409, "Worker already mapped or app environment is unavailable")
      return json({ script, project: project.slug, app: project.app_slug, environment }, 201)
    }
  }
  if (resource === "objectives" && parts.length === 2 && method === "GET") {
    return json(await objectives(
      env.DB, now, url.searchParams.get("app"), url.searchParams.get("environment"),
    ))
  }
  if (resource === "insights" && parts.length === 2 && method === "GET") {
    return json(await listInsights(
      env.DB, url.searchParams.get("app"), url.searchParams.get("environment"),
      url.searchParams.get("includeResolved") === "true",
    ))
  }
  if (resource === "incidents") {
    if (parts.length === 4 && a && /^\d+$/.test(a) && method === "GET") {
      if (b === "bundle") return json(await incidentBundle(env, Number(a), now))
      if (b === "review") {
        const incident = await readIncident(env.DB, Number(a))
        if (!incident) throw new HttpError(404, "incident not found")
        return json({ markdown: draftIncidentReview(incident) })
      }
    }
    if (parts.length === 2 && method === "GET") {
      return json(await listIncidents(
        env.DB, url.searchParams.get("app"), url.searchParams.get("environment"),
        url.searchParams.get("includeResolved") === "true",
      ))
    }
    if (parts.length === 2 && method === "POST") {
      need(scope, "write")
      const input = await bodyOf(request)
      const severity = input.severity ?? 2
      if (severity !== 1 && severity !== 2 && severity !== 3)
        throw new HttpError(400, "severity must be 1, 2 or 3")
      const incident = await openIncident(env.DB, {
        app: validSlug(input.app, "app"),
        environment: validSlug(input.environment ?? "production", "environment"),
        severity,
        title: changeField(input, "title", 160),
      }, actor, now)
      if (!incident) throw new HttpError(409, "incident already open or app environment is unavailable")
      return json(incident, 201)
    }
    if (parts.length === 3 && a && /^\d+$/.test(a) && method === "GET") {
      const incident = await readIncident(env.DB, Number(a))
      if (!incident) throw new HttpError(404, "incident not found")
      return json(incident)
    }
    if (parts.length === 4 && a && /^\d+$/.test(a) && b === "timeline" && method === "POST") {
      need(scope, "write")
      const input = await bodyOf(request)
      const kind = input.kind
      if (kind !== "acknowledge" && kind !== "resolve" && kind !== "note")
        throw new HttpError(400, "kind must be acknowledge, resolve or note")
      const detail = kind === "note" || input.detail !== undefined
        ? changeField(input, "detail", 2000)
        : ""
      const entry = await updateIncident(env.DB, Number(a), kind, detail, actor, now)
      if (!entry) throw new HttpError(409, "incident unavailable or already updated")
      return json(entry, 201)
    }
  }
  if (resource === "jobs") {
    if (parts.length === 2 && method === "GET") {
      return json(await listJobs(env.DB, url.searchParams.get("app"), url.searchParams.get("environment")))
    }
    if (parts.length === 2 && method === "POST") {
      need(scope, "admin")
      const input = await bodyOf(request)
      const app = validSlug(input.app, "app")
      const sdkProject = input.sdkProject === undefined
        ? undefined
        : await projectId(env, changeField(input, "sdkProject", 50))
      if (sdkProject && sdkProject.app_slug !== app)
        throw new HttpError(400, "sdkProject must belong to this app")
      const job = await registerJob(env.DB, {
        app,
        environment: validSlug(input.environment ?? "production", "environment"),
        slug: validSlug(input.slug, "slug"),
        intervalMinutes: jobMinutes(input, "intervalMinutes", 1, 10080),
        graceMinutes: jobMinutes(input, "graceMinutes", 0, 1440),
        runtimeMinutes: jobMinutes(input, "runtimeMinutes", 1, 1440),
      }, now, sdkProject?.id ?? null)
      if (!job) throw new HttpError(409, "job already exists or app environment is unavailable")
      return json(job, 201)
    }
    if (parts.length === 3 && a && /^\d+$/.test(a)) {
      if (method === "GET") {
        const job = await readJob(env.DB, Number(a))
        if (job) return json(job)
      }
      if (method === "PATCH") {
        need(scope, "admin")
        const input = await bodyOf(request)
        if (typeof input.enabled !== "boolean") throw new HttpError(400, "enabled must be a boolean")
        const job = await setJobEnabled(env.DB, Number(a), input.enabled, now)
        if (job) return json(job)
      }
      throw new HttpError(404, "scheduled job unavailable")
    }
  }
  if (resource === "releases" && method === "GET" && parts.length === 2) {
    return json(await listReleases(env.DB, await signalQuery(env, url.searchParams), now))
  }
  if (resource === "changes" && method === "GET" && parts.length === 2) {
    return json(await listChanges(env.DB, await signalQuery(env, url.searchParams), now))
  }

  if (resource === "apps") {
    if (a && b === "policy" && parts.length === 4 && (method === "GET" || method === "PATCH")) {
      const app = validSlug(a, "app")
      const environment = validSlug(url.searchParams.get("environment") ?? "production", "environment")
      let policy
      if (method === "GET") {
        policy = await readEnvironmentPolicy(env.DB, app, environment)
      } else {
        need(scope, "admin")
        const { alertsEnabled, rawRetentionDays } = await bodyOf(request)
        if (alertsEnabled === undefined && rawRetentionDays === undefined)
          throw new HttpError(400, "specify alertsEnabled or rawRetentionDays")
        if (alertsEnabled !== undefined && typeof alertsEnabled !== "boolean")
          throw new HttpError(400, "alertsEnabled must be a boolean")
        if (rawRetentionDays !== undefined && (typeof rawRetentionDays !== "number" ||
            !Number.isInteger(rawRetentionDays) || rawRetentionDays < 0 || rawRetentionDays > DEFAULT_RAW_RETENTION_DAYS))
          throw new HttpError(400, "rawRetentionDays must be a whole number between 0 and 30")
        policy = await setEnvironmentPolicy(env.DB, app, environment, {
          ...(alertsEnabled === undefined ? {} : { alertsEnabled }),
          ...(rawRetentionDays === undefined ? {} : { rawRetentionDays }),
        }, now)
      }
      if (!policy) throw new HttpError(404, "app environment unavailable")
      return json(policy)
    }
    if (a && b === "runbook" && parts.length === 4) {
      const app = validSlug(a, "app")
      const environment = validSlug(url.searchParams.get("environment") ?? "production", "environment")
      if (method === "GET") {
        await requireApp(env, app)
        return json(await getRunbook(env.DB, app, environment))
      }
      if (method === "PUT") {
        need(scope, "admin")
        const input = await bodyOf(request)
        const instructions = typeof input.instructions === "string" ? input.instructions.trim() : ""
        if (!instructions || instructions.length > 6000 ||
            /\p{Cc}/u.test(instructions.replace(/[\n\r\t]/g, ""))) {
          throw new HttpError(400, "instructions must be 1 to 6000 characters of plain text")
        }
        const runbook = await setRunbook(env.DB, { app, environment, instructions, updatedBy: actor, updatedAt: now })
        if (!runbook) throw new HttpError(404, "app environment unavailable")
        return json(runbook)
      }
    }
    if (parts.length === 2 && method === "GET") return json(await readApps(env.DB, now))
    if (parts.length === 2 && method === "POST") {
      need(scope, "admin")
      return json(await createApp(env, await bodyOf(request), now), 201)
    }
    if (parts.length === 3 && a && method === "GET") {
      return json(await appSummary(env, a, now))
    }
  }

  if (resource === "projects" && parts.length === 2) {
    if (method === "GET") return json(await projects(env, url.host, now))
    if (method === "POST") {
      need(scope, "admin")
      return json(await createProject(env, url.host, await bodyOf(request), now), 201)
    }
  }

  if (resource === "projects" && a) {
    if (parts.length === 3 && method === "PATCH") {
      need(scope, "admin")
      const app = validSlug((await bodyOf(request)).app, "app")
      await requireApp(env, app)
      await attachService(env.DB, await projectId(env, a), app)
      return json(await appSummary(env, app, now))
    }
    if (b === "environments" && parts.length === 5 && c && method === "PATCH") {
      need(scope, "admin")
      const project = await projectId(env, a)
      const environment = validSlug(c, "environment")
      const { destination } = await bodyOf(request)
      if (destination !== "kvwn" && destination !== "sentry" && destination !== "unknown") {
        throw new HttpError(400, "destination must be kvwn, sentry, or unknown")
      }
      if (!(await recordDestination(env.DB, project.id, environment, destination, now))) {
        throw new HttpError(404, `no environment called ${environment} for project ${a}`)
      }
      return json(await appSummary(env, project.app_slug, now))
    }
    if (b === "keys") {
      if (parts.length === 4 && method === "GET") {
        return json(await readKeys(env.DB, url.host, (await projectId(env, a)).id))
      }
      if (parts.length === 4 && method === "POST") {
        need(scope, "admin")
        return json(
          await createKey(env, url.host, (await projectId(env, a)).id, await bodyOf(request), now),
          201,
        )
      }
      if (parts.length === 5 && c && method === "DELETE") {
        need(scope, "admin")
        const { id } = await projectId(env, a)
        const key = (await readKeys(env.DB, url.host, id)).find((key) => key.publicKey === c)
        if (!key) throw new HttpError(404, `no such key for project ${a}`)
        await revokeKey(env.DB, key, id)
        forgetProjects()
        return json({ ...key, active: false })
      }
    }
  }

  if (resource === "issues") {
    if (parts.length === 2 && method === "GET")
      return json(await listIssues(env, url.searchParams, now))
    if (parts.length === 4 && a && b && (method === "GET" || method === "PATCH")) {
      if (method === "PATCH") need(scope, "write")
      const row = await issueRow(env, (await projectId(env, a)).id, b)
      if (method === "GET") return json(await issueDetail(env, row, now))
      await setStatus(env, row, await bodyOf(request), now)
      return json(await issueDetail(env, await issueRow(env, row.project_id, row.id), now))
    }
  }

  if (resource === "events" && parts.length === 4 && a && b && method === "GET") {
    return json(await eventDetail(env, (await projectId(env, a)).id, b, now))
  }

  if (resource === "usage" && parts.length === 2 && method === "GET") {
    return json(await usage(env, url.searchParams, now))
  }

  if (resource === "checks") {
    if (parts.length === 2 && method === "GET") {
      return json(await listMonitors(env.DB, url.searchParams.get("app")))
    }
    if (parts.length === 2 && method === "POST") {
      need(scope, "admin")
      const input = await bodyOf(request)
      const app = validSlug(input.app, "app")
      const environment = validSlug(input.environment ?? "production", "environment")
      const slug = validSlug(input.slug, "slug")
      const endpoint = typeof input.url === "string" ? monitorUrl(input.url) : undefined
      if (!endpoint) throw new HttpError(400, "url must be a public HTTPS endpoint")
      const exists = await env.DB.prepare(
        "SELECT 1 FROM app_environments WHERE app_slug = ? AND environment = ?",
      )
        .bind(app, environment)
        .first()
      if (!exists) throw new HttpError(404, `no environment called ${environment} for app ${app}`)
      const monitor = await addMonitor(env.DB, { app, environment, slug, url: endpoint })
      if (!monitor)
        throw new HttpError(409, `a check called ${slug} already exists for ${app}/${environment}`)
      return json(monitor, 201)
    }
    if (parts.length === 3 && a && method === "GET") {
      const monitor = /^\d+$/.test(a) ? await readMonitor(env.DB, Number(a)) : null
      if (!monitor) throw new HttpError(404, `no check with id ${a}`)
      return json(monitor)
    }
  }

  if (resource === "tokens") {
    need(scope, "admin")
    if (parts.length === 2 && method === "GET") {
      const rows = await env.DB.prepare(
        "SELECT * FROM api_tokens ORDER BY created_at DESC",
      ).all<TokenRow>()
      return json(rows.results.map(tokenInfo))
    }
    if (parts.length === 2 && method === "POST") {
      return json(await createToken(env, await bodyOf(request), now), 201)
    }
    if (parts.length === 3 && a && method === "DELETE") {
      if (!/^[0-9a-f]{12}$/.test(a)) throw new HttpError(400, "a token id is 12 hex characters")
      await env.DB.prepare(
        "UPDATE api_tokens SET revoked_at = ? WHERE hash LIKE ? AND revoked_at IS NULL",
      )
        .bind(now, `${a}%`)
        .run()
      return json({ revoked: a })
    }
  }

  throw new HttpError(404, `no such route: ${method} ${url.pathname}`)
}

export async function handleApi(
  request: Request,
  env: Env,
  ctx: WaitUntil,
  now: number = Date.now(),
): Promise<Response> {
  try {
    return await route(request, env, ctx, now)
  } catch (error) {
    if (error instanceof HttpError) {
      const body: ApiError = { error: error.message, ...(error.hint ? { hint: error.hint } : {}) }
      return json(body, error.status)
    }
    console.error("kvwn: api failed", error instanceof Error ? error.message : error)
    return json({ error: "internal error" } satisfies ApiError, 500)
  }
}
