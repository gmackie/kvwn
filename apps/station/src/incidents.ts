import type { Incident, IncidentTimelineEntry } from "./api-types.ts"
import type { SqlDatabase } from "./env.ts"
import { listMonitors } from "./monitoring.ts"
import { getRunbook } from "./runbooks.ts"

const fields = `id, app_slug AS app, environment, severity, state, title, owner,
  opened_at AS openedAt, updated_at AS updatedAt, resolved_at AS resolvedAt`
const minute = 60000
const deploymentId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i

export async function listIncidents(
  db: SqlDatabase,
  app: string | null,
  environment: string | null,
  includeResolved: boolean,
) {
  const result = await db.prepare(`
    SELECT ${fields} FROM incidents
    WHERE (? IS NULL OR app_slug = ?) AND (? IS NULL OR environment = ?)
      AND (? = 1 OR resolved_at IS NULL)
    ORDER BY opened_at DESC, id DESC LIMIT 100
  `).bind(app, app, environment, environment, includeResolved ? 1 : 0).all<Incident>()
  return result.results
}

export async function readIncident(db: SqlDatabase, id: number) {
  const incident = await db.prepare(`
    SELECT ${fields}, (SELECT MIN(occurred_at) FROM incident_timeline t
      WHERE t.incident_id = incidents.id AND t.kind = 'acknowledge') AS acknowledgedAt
    FROM incidents WHERE id = ?
  `).bind(id).first<Incident & { acknowledgedAt: number | null }>()
  if (!incident) return null
  const [timeline, changes, issues, checks, runbook] = await Promise.all([
    db.prepare(`
      SELECT kind, actor, detail, occurred_at AS occurredAt
      FROM incident_timeline WHERE incident_id = ? ORDER BY id DESC LIMIT 100
    `).bind(id).all<IncidentTimelineEntry>(),
    db.prepare(`
      WITH scoped AS (
        SELECT c.id, p.slug AS project, c.release, c.kind, c.occurred_at AS occurredAt,
          c.source, c.external_id AS externalId,
          EXISTS (SELECT 1 FROM incident_timeline t
            WHERE t.incident_id = ? AND t.alert_id = 'change.error-spike/' || c.id) AS linkedToAlert
        FROM release_changes c JOIN projects p ON p.id = c.project_id
        WHERE p.app_slug = ? AND c.environment = ? AND c.kind IN ('deploy', 'rollback', 'ota', 'store', 'migration')
      )
      SELECT * FROM scoped WHERE linkedToAlert OR occurredAt BETWEEN ? AND ?
      ORDER BY linkedToAlert DESC, occurredAt DESC, id DESC LIMIT 10
    `).bind(id, incident.app, incident.environment, incident.openedAt - 30 * minute, incident.openedAt).all<{
      id: number; project: string; release: string; kind: string; occurredAt: number
      source: string; externalId: string; linkedToAlert: number
    }>(),
    db.prepare(`
      SELECT i.id, i.project_id AS projectId, i.title, e.events, e.last_seen AS lastSeen
      FROM issue_environments e JOIN issues i ON i.id = e.issue_id AND i.project_id = e.project_id
      JOIN projects p ON p.id = i.project_id
      WHERE p.app_slug = ? AND e.environment = ? AND e.last_seen BETWEEN ? AND ?
      ORDER BY e.last_seen DESC, e.events DESC LIMIT 10
    `).bind(
      incident.app, incident.environment, incident.openedAt - 60 * minute,
      incident.resolvedAt ?? Date.now(),
    ).all<{ id: string; projectId: number; title: string; events: number; lastSeen: number }>(),
    listMonitors(db, incident.app),
    getRunbook(db, incident.app, incident.environment),
  ])
  const candidate = changes.results[0]
  const rollback = !incident.resolvedAt && candidate?.kind === "deploy" && candidate.source === "forgegraph" &&
      deploymentId.test(candidate.externalId)
    ? { release: candidate.release, command: `forge deploy rollback ${candidate.externalId}` }
    : null
  return {
    ...incident,
    runbook,
    rollback,
    timeline: timeline.results.reverse(),
    changes: changes.results.map((change) => ({ ...change, linkedToAlert: change.linkedToAlert !== 0 })),
    issues: issues.results,
    checks: checks.filter((check) => check.environment === incident.environment),
  }
}

type IncidentDetail = NonNullable<Awaited<ReturnType<typeof readIncident>>>

export function incidentTimings(incident: IncidentDetail) {
  return {
    timeToAcknowledgeMs: incident.acknowledgedAt === null ? null : Math.max(0, incident.acknowledgedAt - incident.openedAt),
    timeToResolveMs: incident.resolvedAt === null ? null : Math.max(0, incident.resolvedAt - incident.openedAt),
  }
}

const markdownText = (value: string) => value.replace(/\s+/g, " ").replace(/[\\*_`[\]<>#]/g, "\\$&")
const minutes = (ms: number | null) => ms === null ? "No acknowledgement recorded" : `${(ms / minute).toFixed(2)} min`

export function draftIncidentReview(incident: IncidentDetail) {
  const timing = incidentTimings(incident)
  const candidate = incident.changes[0]
  return [
    `# Incident #${incident.id} review`,
    "",
    `${markdownText(incident.title)} · SEV${incident.severity} · ${incident.app}/${incident.environment}`,
    "",
    "## Impact and recovery",
    "",
    "- Affected users and impact window",
    `- Time to acknowledge · ${minutes(timing.timeToAcknowledgeMs)}`,
    `- Time to resolve · ${timing.timeToResolveMs === null ? "Incident still open" : minutes(timing.timeToResolveMs)}`,
    ...(candidate ? [`- ${candidate.linkedToAlert ? "Change linked to alert" : "Nearest preceding change"} · ${markdownText(candidate.release)}`] : []),
    "",
    "## Timeline (UTC)",
    "",
    ...incident.timeline.map((entry) =>
      `- ${new Date(entry.occurredAt).toISOString()} · ${markdownText(entry.kind)} · ${markdownText(entry.actor)} · ${markdownText(entry.detail)}`),
    "",
    "## Confirmed cause",
    "",
    "",
    "## Follow-ups",
    "",
    "- [ ] Add an owner and a due date for each action.",
  ].join("\n")
}

export function openIncident(
  db: SqlDatabase,
  input: Pick<Incident, "app" | "environment" | "severity" | "title">,
  actor: string,
  now: number,
) {
  return db.prepare(`
    INSERT INTO incidents (app_slug, environment, severity, title, opened_by, opened_at, updated_at)
    SELECT ?, ?, ?, ?, ?, ?, ?
    WHERE EXISTS (SELECT 1 FROM app_environments WHERE app_slug = ? AND environment = ?)
    ON CONFLICT (app_slug, environment) WHERE resolved_at IS NULL DO NOTHING
    RETURNING ${fields}
  `).bind(
    input.app, input.environment, input.severity, input.title, actor, now, now,
    input.app, input.environment,
  ).first<Incident>()
}

export function updateIncident(
  db: SqlDatabase,
  id: number,
  kind: "acknowledge" | "resolve" | "note",
  detail: string,
  actor: string,
  now: number,
) {
  return db.prepare(`
    INSERT INTO incident_timeline (incident_id, kind, detail, actor, occurred_at)
    SELECT id, ?, ?, ?, ? FROM incidents WHERE id = ?
      AND (? = 'note' OR (? = 'resolve' AND resolved_at IS NULL) OR (? = 'acknowledge' AND state = 'open'))
    RETURNING kind, actor, detail, occurred_at AS occurredAt
  `).bind(kind, detail, actor, now, id, kind, kind, kind).first<IncidentTimelineEntry>()
}

export async function detectChangeSpikes(db: SqlDatabase, now: number): Promise<void> {
  const cutoff = Math.floor(now / minute) * minute
  await db.prepare(`
    WITH candidates AS (
      SELECT c.id, c.project_id, c.environment, c.release, c.occurred_at,
        ((c.occurred_at + 59999) / 60000) * 60000 AS minute_after,
        MIN(30, CAST((? - c.occurred_at) / 60000 AS INTEGER)) * 60000 AS window
      FROM release_changes c WHERE c.environment = 'production' AND c.kind IN ('deploy', 'ota', 'rollback')
        AND c.occurred_at BETWEEN ? AND ?
        AND NOT EXISTS (SELECT 1 FROM release_changes newer WHERE newer.project_id = c.project_id
          AND newer.environment = c.environment AND newer.occurred_at > c.occurred_at
          AND newer.occurred_at < ? AND newer.kind IN ('deploy', 'ota', 'rollback'))
    ), counts AS (
      SELECT c.id, c.project_id, c.release,
        SUM(CASE WHEN e.minute >= c.minute_after THEN e.errors ELSE 0 END) AS after_count,
        SUM(CASE WHEN e.minute < c.minute_after - 60000 THEN e.errors ELSE 0 END) AS before_count
      FROM candidates c JOIN project_error_minutes e ON e.project_id = c.project_id
        AND e.minute >= c.minute_after - 60000 - c.window
        AND e.minute < MIN(?, c.minute_after + c.window)
      GROUP BY c.id, c.project_id, c.release
    )
    INSERT OR IGNORE INTO alert_outbox (id, app_slug, environment, kind, reference, created_at)
    SELECT 'change.error-spike/' || c.id, p.app_slug, 'production', 'change.error-spike',
      p.slug || '/' || c.release || ' (' || c.after_count || ' reports; previous window ' || c.before_count || ')', ?
    FROM counts c JOIN projects p ON p.id = c.project_id
    WHERE c.after_count >= 10 AND c.after_count >= 3 * c.before_count
  `).bind(cutoff, cutoff - 35 * minute, cutoff - 5 * minute, cutoff, cutoff, now).run()
}

export async function cleanIncidentCounters(db: SqlDatabase, now: number): Promise<void> {
  await db.prepare(`
    DELETE FROM project_error_minutes
    WHERE rowid IN (SELECT rowid FROM project_error_minutes WHERE minute < ? LIMIT 1000)
  `).bind(now - 1440 * minute).run()
}
