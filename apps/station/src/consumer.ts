/**
 * The queue consumer: turns accepted events into issues.
 *
 * Only one batch runs at a time (the queue's `max_concurrency` is 1), so the read-then-write
 * below cannot race with itself: two copies of a brand new error never both count as the first.
 * Each project's part of a batch is applied to D1 in one transaction. Delivery is at least once:
 * if the Worker dies after the transaction commits and before the messages are acknowledged, the
 * batch is delivered again and those events are counted twice. That is rare and only ever
 * over-counts, which is the right way round for an error tracker.
 */

import { type IntakeEvent, fingerprintOf, isRecord, issueIdFor, normalizeEvent } from "@kvwn/intake"
import type {
  Env,
  EventMessage,
  MessageBatch,
  QueuedMessage,
  SqlDatabase,
  SqlStatement,
  StationMessage,
} from "./env.ts"
import { gunzipJson, gzipJson } from "./gzip.ts"
import { DAY_MS, dayOf, hourOf } from "./limits.ts"
import { PRODUCTION, type Project, projectForEnvironment } from "./projects.ts"
import { usageStatement } from "./usage.ts"

interface Work {
  readonly message: QueuedMessage<StationMessage>
  readonly body: EventMessage
  readonly environment: string
  readonly event: IntakeEvent
  readonly fingerprint: string
}

/** What is known about an issue while a batch is applied: its row, plus this batch's changes. */
interface IssueState {
  readonly id: string
  readonly isNew: boolean
  status: string
  resolvedAt: number | null
  rawWindowStart: number
  rawWindowCount: number
  // Changes from this batch:
  added: number
  firstSeen: number
  lastSeen: number
  lastRelease: string | undefined
  regressedAt: number | undefined
  sampleEventId: string | undefined
  /** The event a new issue is described by. */
  readonly first: IntakeEvent
}

/** What applying a batch produced, for alerts (Phase 2) and for tests. */
export interface Applied {
  readonly newIssues: Array<{ projectId: number; issueId: string; title: string }>
  readonly regressions: Array<{ projectId: number; issueId: string }>
  /** Projects with an environment that reached its daily cap in this batch. */
  readonly paused: number[]
}

export interface BatchResult extends Applied {
  processed: number
  failed: number
}

const placeholders = (n: number): string => Array.from({ length: n }, () => "?").join(", ")

function rawKey(project: Project, event: IntakeEvent): string {
  const date = new Date(event.timestamp).toISOString().slice(0, 10)
  const prefix = project.environment === PRODUCTION ? "" : `${project.environment}/`
  return `events/${project.id}/${date}/${prefix}${event.eventId}.json.gz`
}

async function acceptedToday(db: SqlDatabase, project: Project, now: number): Promise<number> {
  const row = await db
    .prepare(
      `SELECT COALESCE(SUM(quantity), 0) AS n FROM usage_by_environment
       WHERE project_id = ? AND environment = ? AND hour >= ? AND category = 'error' AND outcome = 'accepted'`,
    )
    .bind(project.id, project.environment, dayOf(now))
    .first<{ n: number }>()
  return row?.n ?? 0
}

async function applyProject(
  env: Env,
  project: Project,
  work: Work[],
  now: number,
): Promise<Applied> {
  const result: Applied = { newIssues: [], regressions: [], paused: [] }
  const db = env.DB
  const projectId = project.id
  const environment = project.environment
  const production = environment === PRODUCTION
  const statements: SqlStatement[] = []

  // The daily cap, exactly: anything past it is over quota and this environment is paused.
  let room = Math.max(0, project.limits.eventsPerDay - (await acceptedToday(db, project, now)))
  const kept: Work[] = []
  let overQuota = 0
  for (const item of work) {
    if (room > 0) {
      kept.push(item)
      room -= 1
    } else overQuota += 1
  }
  if (overQuota > 0) {
    statements.push(
      usageStatement(db, projectId, hourOf(now), "error", "over_quota", overQuota, environment),
    )
  }
  if (room === 0 && project.pausedUntil <= now) {
    statements.push(
      production
        ? db
            .prepare("UPDATE projects SET paused_until = ? WHERE id = ?")
            .bind(dayOf(now) + DAY_MS, projectId)
        : db
            .prepare(
              "UPDATE project_environments SET paused_until = ? WHERE project_id = ? AND environment = ?",
            )
            .bind(dayOf(now) + DAY_MS, projectId, environment),
    )
    statements.push(
      db
        .prepare(`
      INSERT OR IGNORE INTO alert_outbox (id, app_slug, environment, kind, reference, created_at)
      SELECT ?, app_slug, ?, 'quota.paused', slug, ? FROM projects WHERE id = ?
    `)
        .bind(`quota/${projectId}/${environment}/${dayOf(now)}`, environment, now, projectId),
    )
    result.paused.push(projectId)
  }

  // Which issues these fingerprints already belong to.
  const prints = [...new Set(kept.map((w) => w.fingerprint))]
  const issueOf = new Map<string, string>()
  if (prints.length > 0) {
    const rows = await db
      .prepare(
        `SELECT fingerprint, issue_id FROM fingerprints WHERE project_id = ? AND fingerprint IN (${placeholders(prints.length)})`,
      )
      .bind(projectId, ...prints)
      .all<{ fingerprint: string; issue_id: string }>()
    for (const row of rows.results) issueOf.set(row.fingerprint, row.issue_id)
  }
  const knownIds = [...new Set(issueOf.values())]
  const issues = new Map<string, IssueState>()
  if (knownIds.length > 0) {
    const rows = await db
      .prepare(
        `SELECT i.id, i.status, i.resolved_at,
           CASE WHEN ? = 'production' THEN i.raw_window_start ELSE COALESCE(e.raw_window_start, 0) END AS raw_window_start,
           CASE WHEN ? = 'production' THEN i.raw_window_count ELSE COALESCE(e.raw_window_count, 0) END AS raw_window_count
         FROM issues i LEFT JOIN issue_environments e
           ON e.project_id = i.project_id AND e.issue_id = i.id AND e.environment = ?
         WHERE i.project_id = ? AND i.id IN (${placeholders(knownIds.length)})`,
      )
      .bind(environment, environment, environment, projectId, ...knownIds)
      .all<{
        id: string
        status: string
        resolved_at: number | null
        raw_window_start: number
        raw_window_count: number
      }>()
    const byId = new Map(rows.results.map((row) => [row.id, row]))
    for (const item of kept) {
      const id = issueOf.get(item.fingerprint)
      const row = id === undefined ? undefined : byId.get(id)
      if (!row || issues.has(row.id)) continue
      issues.set(row.id, {
        id: row.id,
        isNew: false,
        status: row.status,
        resolvedAt: row.resolved_at,
        rawWindowStart: row.raw_window_start,
        rawWindowCount: row.raw_window_count,
        added: 0,
        firstSeen: item.event.timestamp,
        lastSeen: item.event.timestamp,
        lastRelease: undefined,
        regressedAt: undefined,
        sampleEventId: undefined,
        first: item.event,
      })
    }
  }

  const hourly = new Map<string, number>()
  const tags = new Map<string, number>()
  const bump = (map: Map<string, number>, key: string) => map.set(key, (map.get(key) ?? 0) + 1)
  const stored: Array<{ work: Work; issueId: string; key: string }> = []

  for (const item of kept) {
    const { event } = item
    let issueId = issueOf.get(item.fingerprint)
    let issue = issueId === undefined ? undefined : issues.get(issueId)
    if (!issue) {
      // A fingerprint nobody has seen, or one whose issue row is gone: start an issue.
      issueId = issueIdFor(item.fingerprint)
      issue = issues.get(issueId)
      if (!issue) {
        issue = {
          id: issueId,
          isNew: true,
          status: "unresolved",
          resolvedAt: null,
          rawWindowStart: 0,
          rawWindowCount: 0,
          added: 0,
          firstSeen: event.timestamp,
          lastSeen: event.timestamp,
          lastRelease: undefined,
          regressedAt: undefined,
          sampleEventId: undefined,
          first: event,
        }
        issues.set(issueId, issue)
        result.newIssues.push({ projectId, issueId, title: event.title })
      }
      issueOf.set(item.fingerprint, issueId)
      statements.push(
        db
          .prepare(
            // DO UPDATE repairs a fingerprint left pointing at an issue that no longer exists.
            "INSERT INTO fingerprints (project_id, fingerprint, issue_id, first_seen) VALUES (?, ?, ?, ?) ON CONFLICT (project_id, fingerprint) DO UPDATE SET issue_id = excluded.issue_id",
          )
          .bind(projectId, item.fingerprint, issueId, now),
      )
    }

    issue.added += 1
    issue.firstSeen = Math.min(issue.firstSeen, event.timestamp)
    issue.lastSeen = Math.max(issue.lastSeen, event.timestamp)
    if (event.release !== undefined) issue.lastRelease = event.release

    // Resolved, and it happened again after that: a regression. Ignored issues stay ignored.
    if (issue.status === "resolved" && event.timestamp > (issue.resolvedAt ?? 0)) {
      issue.status = "unresolved"
      issue.regressedAt = now
      result.regressions.push({ projectId, issueId: issue.id })
    }

    // Keep a raw copy of the first event of an issue, then a few an hour.
    const window = hourOf(item.body.receivedAt)
    if (issue.rawWindowStart !== window) {
      issue.rawWindowStart = window
      issue.rawWindowCount = 0
    }
    const first = issue.isNew && issue.added === 1
    if (project.rawRetentionDays > 0 && item.body.receivedAt > now - project.rawRetentionDays * DAY_MS &&
        (first || issue.rawWindowCount < project.limits.rawPerIssuePerHour)) {
      issue.rawWindowCount += 1
      issue.sampleEventId = event.eventId
      stored.push({ work: item, issueId: issue.id, key: rawKey(project, event) })
    }

    bump(hourly, `${issue.id}\n${hourOf(event.timestamp)}`)
    for (const [key, value] of [
      ["release", event.release],
      ["environment", environment],
      ["os", event.os],
      ["device", event.device],
    ] as const) {
      if (value !== undefined) bump(tags, `${issue.id}\n${key}\n${value.slice(0, 120)}`)
    }
  }

  // Raw copies go to R2 before the transaction. If the transaction then fails, the batch is
  // retried and writes the same objects again under the same keys.
  await Promise.all(
    stored.map(({ work: w, key }) =>
      env.EVENTS.put(key, w.body.gz, { customMetadata: { project: String(projectId) } }),
    ),
  )

  for (const issue of issues.values()) {
    if (issue.added === 0) continue
    const e = issue.first
    const thrown = e.exceptions[0]
    if (issue.isNew) {
      statements.push(
        db
          .prepare(
            "INSERT OR IGNORE INTO issues (project_id, id, status, title, type, value, culprit, level, platform, handled, first_seen, last_seen, events, first_release) VALUES (?, ?, 'unresolved', ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)",
          )
          .bind(
            projectId,
            issue.id,
            e.title,
            thrown?.type ?? "",
            (thrown?.value ?? e.message ?? "").slice(0, 2000),
            e.culprit ?? null,
            e.level,
            e.platform,
            thrown?.handled === undefined ? null : thrown.handled ? 1 : 0,
            issue.firstSeen,
            issue.lastSeen,
            e.release ?? null,
          ),
      )
    }
    // This runs before the sightings upsert in the same batch. If a fingerprint was already
    // seen in another environment, delivery can label its first production sighting separately.
    if (issue.status !== "ignored")
      statements.push(
        db
          .prepare(`
      INSERT OR IGNORE INTO alert_outbox (id, app_slug, environment, kind, reference, created_at)
      SELECT ?, app_slug, ?, ?, slug || '/' || ?, ? FROM projects WHERE id = ?
        AND NOT EXISTS (
          SELECT 1 FROM issue_environments WHERE project_id = ? AND issue_id = ? AND environment = ?
        )
    `)
          .bind(
            `issue.first/${projectId}/${issue.id}/${environment}`,
            environment,
            production && !issue.isNew ? "issue.reached-production" : "issue.new",
            issue.id,
            now,
            projectId,
            projectId,
            issue.id,
            environment,
          ),
      )
    if (issue.regressedAt !== undefined)
      statements.push(
        db
          .prepare(`
      INSERT OR IGNORE INTO alert_outbox (id, app_slug, environment, kind, reference, created_at)
      SELECT ?, app_slug, ?, 'issue.regressed', slug || '/' || ?, ? FROM projects WHERE id = ?
    `)
          .bind(
            `issue.regressed/${projectId}/${issue.id}/${issue.regressedAt}`,
            environment,
            issue.id,
            now,
            projectId,
          ),
      )
    statements.push(
      db
        .prepare(`
          INSERT INTO issue_environments
            (project_id, issue_id, environment, first_seen, last_seen, events, raw_window_start, raw_window_count)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (project_id, issue_id, environment) DO UPDATE SET
            first_seen = MIN(first_seen, excluded.first_seen),
            last_seen = MAX(last_seen, excluded.last_seen),
            events = events + excluded.events,
            raw_window_start = excluded.raw_window_start,
            raw_window_count = excluded.raw_window_count
        `)
        .bind(
          projectId,
          issue.id,
          environment,
          issue.firstSeen,
          issue.lastSeen,
          issue.added,
          issue.rawWindowStart,
          issue.rawWindowCount,
        ),
      db
        .prepare(`
          UPDATE issues SET events = events + ?, first_seen = MIN(first_seen, ?),
            last_seen = MAX(last_seen, ?), last_release = COALESCE(?, last_release),
            ${production ? "raw_window_start = ?, raw_window_count = ?," : ""}
            sample_event_id = COALESCE(?, sample_event_id), status = ?, regressed_at = COALESCE(?, regressed_at),
            regressions = regressions + ?, resolved_at = CASE WHEN ? IS NULL THEN resolved_at ELSE NULL END
          WHERE project_id = ? AND id = ?
        `)
        .bind(
          issue.added,
          issue.firstSeen,
          issue.lastSeen,
          issue.lastRelease ?? null,
          ...(production ? [issue.rawWindowStart, issue.rawWindowCount] : []),
          issue.sampleEventId ?? null,
          issue.status,
          issue.regressedAt ?? null,
          issue.regressedAt === undefined ? 0 : 1,
          issue.regressedAt ?? null,
          projectId,
          issue.id,
        ),
    )
  }
  for (const { work: w, issueId, key } of stored) {
    statements.push(
      db
        .prepare(
          "INSERT OR IGNORE INTO events (project_id, event_id, issue_id, timestamp, received_at, level, release, environment, title, object_key, bytes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(
          projectId,
          w.event.eventId,
          issueId,
          w.event.timestamp,
          w.body.receivedAt,
          w.event.level,
          w.event.release ?? null,
          environment,
          w.event.title,
          key,
          w.body.gz.byteLength,
        ),
    )
  }
  for (const [key, n] of hourly) {
    const [issueId, hour] = key.split("\n") as [string, string]
    statements.push(
      db
        .prepare(
          "INSERT INTO issue_hourly (project_id, issue_id, hour, events) VALUES (?, ?, ?, ?) ON CONFLICT (project_id, issue_id, hour) DO UPDATE SET events = events + excluded.events",
        )
        .bind(projectId, issueId, Number(hour), n),
    )
  }
  for (const [key, n] of tags) {
    const [issueId, tag, value] = key.split("\n") as [string, string, string]
    statements.push(
      db
        .prepare(
          "INSERT INTO issue_tags (project_id, issue_id, key, value, events) VALUES (?, ?, ?, ?, ?) ON CONFLICT (project_id, issue_id, key, value) DO UPDATE SET events = events + excluded.events",
        )
        .bind(projectId, issueId, tag, value, n),
    )
  }
  if (kept.length > 0) {
    statements.push(
      usageStatement(db, projectId, hourOf(now), "error", "accepted", kept.length, environment),
    )
    if (production) {
      statements.push(db.prepare(`
        INSERT INTO project_error_minutes (project_id, minute, errors) VALUES (?, ?, ?)
        ON CONFLICT (project_id, minute) DO UPDATE SET errors = errors + excluded.errors
      `).bind(projectId, Math.floor(now / 60000) * 60000, kept.length))
    }
  }
  if (statements.length > 0) await db.batch(statements)
  return result
}

/** Read one message into an event and its fingerprint, or undefined if it cannot be read. */
async function open(
  message: QueuedMessage<StationMessage>,
  now: number,
): Promise<Work | undefined> {
  const body = message.body
  if (
    !isRecord(body) ||
    (body.v !== 1 && body.v !== 2) ||
    body.kind !== "event" ||
    !(body.gz instanceof Uint8Array)
  ) {
    return undefined
  }
  try {
    const environment = body.v === 1 ? PRODUCTION : body.environment
    if (typeof environment !== "string") return undefined
    const payload = await gunzipJson(body.gz)
    if (!isRecord(payload)) return undefined
    const pinned = { ...payload, environment }
    const event = normalizeEvent(pinned, { now: body.receivedAt ?? now })
    // Messages queued by the previous Worker may still contain the SDK's environment.
    const gz = payload.environment === environment ? body.gz : await gzipJson(pinned)
    return {
      message,
      body: { ...body, gz },
      environment,
      event,
      fingerprint: (await fingerprintOf(event)).hash,
    }
  } catch {
    return undefined
  }
}

export async function handleQueue(
  batch: MessageBatch<StationMessage>,
  env: Env,
  now: number = Date.now(),
): Promise<BatchResult> {
  const result: BatchResult = {
    newIssues: [],
    regressions: [],
    paused: [],
    processed: 0,
    failed: 0,
  }
  const byEnvironment = new Map<string, Work[]>()
  for (const message of batch.messages) {
    const work = await open(message, now)
    if (!work) {
      // Unreadable now means unreadable on every retry. Drop it rather than loop.
      message.ack()
      result.failed += 1
      continue
    }
    const key = `${work.body.projectId}:${work.environment}`
    const list = byEnvironment.get(key) ?? []
    list.push(work)
    byEnvironment.set(key, list)
  }

  const apply = async (project: Project, work: Work[]): Promise<void> => {
    const applied = await applyProject(env, project, work, now)
    result.newIssues.push(...applied.newIssues)
    result.regressions.push(...applied.regressions)
    result.paused.push(...applied.paused)
    for (const item of work) item.message.ack()
    result.processed += work.length
  }
  const retry = (work: Work[], error: unknown): void => {
    // After the queue's retry limit these go to the dead-letter queue, where kvwn's own
    // Queues view shows them.
    console.error("kvwn: could not apply events", error instanceof Error ? error.message : error)
    for (const item of work) item.message.retry({ delaySeconds: 30 })
    result.failed += work.length
  }

  for (const work of byEnvironment.values()) {
    const first = work[0]!
    let project: Project | undefined
    try {
      project = await projectForEnvironment(env.DB, first.body.projectId, first.environment)
    } catch (error) {
      retry(work, error)
      continue
    }
    if (!project) {
      for (const item of work) item.message.ack()
      continue
    }
    try {
      await apply(project, work)
    } catch (error) {
      // Nothing was applied: a project's share is one transaction. If the cause is one event
      // the database will not take, applying them one at a time lets the others through.
      if (work.length === 1) retry(work, error)
      else {
        for (const item of work) {
          try {
            await apply(project, [item])
          } catch (single) {
            retry([item], single)
          }
        }
      }
    }
  }
  return result
}
