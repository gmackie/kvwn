import type { Insight, Objective } from "./api-types.ts"
import { readApps } from "./catalogue.ts"
import type { SqlDatabase } from "./env.ts"
import { DAY_MS, HOUR_MS, hourOf } from "./limits.ts"
import { platformFindings } from "./platform-insights.ts"
import { workerBaselineFindings } from "./worker-baselines.ts"
import { WORKER_ERROR_BUDGET, settledWorkerHour } from "./worker-metrics.ts"

interface ObjectiveRow {
  app: string
  environment: string
  subject: string
  good: number
  total: number
  newest: number | null
}

export async function objectives(
  db: SqlDatabase,
  now: number,
  app: string | null,
  environment: string | null,
): Promise<Objective[]> {
  const start = hourOf(now - 30 * DAY_MS)
  const [checks, mobile, workers] = await Promise.all([
    db.prepare(`
      SELECT m.app_slug AS app, m.environment, m.slug AS subject, COALESCE(SUM(u.passed), 0) AS good,
        COALESCE(SUM(u.checks), 0) AS total, m.last_checked_at AS newest
      FROM uptime_monitors m LEFT JOIN uptime_hourly u ON u.monitor_id = m.id AND u.hour >= ?
      WHERE m.enabled = 1 AND (? IS NULL OR m.app_slug = ?) AND (? IS NULL OR m.environment = ?)
      GROUP BY m.id ORDER BY m.app_slug, m.environment, m.slug
    `).bind(start, app, app, environment, environment).all<ObjectiveRow>(),
    db.prepare(`
      SELECT p.app_slug AS app, pe.environment, p.slug AS subject,
        COALESCE(SUM(s.started - s.crashed), 0) AS good, COALESCE(SUM(s.started), 0) AS total,
        MAX(s.hour) AS newest
      FROM projects p JOIN project_environments pe ON pe.project_id = p.id
      LEFT JOIN session_hourly s ON s.project_id = p.id AND s.environment = pe.environment AND s.hour >= ?
      WHERE p.platform IN ('react-native', 'ios', 'android', 'java', 'cocoa')
        AND (? IS NULL OR p.app_slug = ?) AND (? IS NULL OR pe.environment = ?)
      GROUP BY p.id, pe.environment ORDER BY p.app_slug, pe.environment, p.slug
    `).bind(start, app, app, environment, environment).all<ObjectiveRow>(),
    db.prepare(`
      SELECT p.app_slug AS app, b.environment, b.script AS subject,
        COALESCE(SUM(m.requests - m.errors), 0) AS good, COALESCE(SUM(m.requests), 0) AS total,
        MAX(m.hour) AS newest
      FROM worker_metrics_bindings b JOIN projects p ON p.id = b.project_id
      LEFT JOIN worker_hourly m ON m.script = b.script AND m.hour >= ?
      WHERE (? IS NULL OR p.app_slug = ?) AND (? IS NULL OR b.environment = ?)
      GROUP BY b.script ORDER BY p.app_slug, b.environment, b.script
    `).bind(start, app, app, environment, environment).all<ObjectiveRow>(),
  ])
  function summarize(row: ObjectiveRow, kind: Objective["kind"], target: number, minimum: number): Objective {
    const maxAge = kind === "uptime" ? 5 * 60_000 : kind === "worker" ? 6 * HOUR_MS : 7 * DAY_MS
    const fresh = row.newest !== null && now - row.newest <= maxAge
    const rate = fresh && row.total >= minimum && row.good >= 0 ? row.good / row.total : null
    return {
      ...row,
      kind,
      target,
      rate,
      remainingBudget: rate === null ? null : Math.max(0, (rate - target) / (1 - target)),
      state: rate === null ? "insufficient" : rate >= target ? "meeting" : "below",
    }
  }
  return [
    ...checks.results.map((row) => summarize(row, "uptime", 0.999, 60)),
    ...mobile.results.map((row) => summarize(row, "crash-free", 0.995, 50)),
    ...workers.results.map((row) => summarize(row, "worker", 1 - WORKER_ERROR_BUDGET, 1000)),
  ]
}

type Finding = Omit<Insight, "openedAt" | "lastSeenAt" | "closedAt">

export async function evaluateInsightsIfDue(db: SqlDatabase, now: number): Promise<void> {
  const hour = settledWorkerHour(now)
  const last = await db.prepare(`
    SELECT e.completed_at AS completedAt, EXISTS (
      SELECT 1 FROM resource_metrics_collection c WHERE c.completed_hour >= ? AND c.attempted_at > e.completed_at
    ) AS freshResources
    FROM insight_evaluation e WHERE e.id = 1
  `).bind(hour).first<{ completedAt: number; freshResources: number }>()
  if (last && !last.freshResources && settledWorkerHour(last.completedAt) >= hour) return
  await evaluateInsights(db, now)
}

export async function evaluateInsights(db: SqlDatabase, now: number): Promise<void> {
  const [apps, budgets, baselines, platform] = await Promise.all([
    readApps(db, now), objectives(db, now, null, "production"), workerBaselineFindings(db, now), platformFindings(db, now),
  ])
  const findings: Finding[] = [...baselines, ...platform.findings]
  for (const app of apps) {
    for (const service of app.services) {
      for (const cell of service.environments) {
        const environment = cell.environment
        const subject = service.slug
        if (cell.destination === "sentry") {
          findings.push({
            id: `coverage.sentry/${service.id}/${environment}`,
            app: app.slug, environment, subject, kind: "coverage",
            title: "Service still sends to Sentry", evidence: "The recorded destination is Sentry.",
          })
        }
        if (cell.destination === "kvwn" && cell.configuredAt != null &&
            now - cell.configuredAt > DAY_MS && cell.reportState !== "observed") {
          findings.push({
            id: `coverage.awaiting/${service.id}/${environment}`,
            app: app.slug, environment, subject, kind: "coverage",
            title: "Waiting for first KVWN telemetry",
            evidence: cell.reportState === "cutover_hour"
              ? "The latest report was in the cutover hour. Its order relative to the change is unknown."
              : "No accepted error or session has been recorded since the destination changed.",
          })
        }
        if (cell.pausedUntil !== null) {
          findings.push({
            id: `quota.paused/${service.id}/${environment}`,
            app: app.slug, environment, subject, kind: "quota", title: "Error quota reached",
            evidence: `This service accepted ${cell.acceptedToday} errors today and is paused until ${new Date(cell.pausedUntil).toISOString()}.`,
          })
        }
      }
    }
  }
  for (const budget of budgets) {
    if (budget.state !== "below" || budget.rate === null) continue
    findings.push({
      id: `objective.${budget.kind}/${budget.app}/${budget.environment}/${budget.subject}`,
      app: budget.app, environment: budget.environment, subject: budget.subject, kind: "objective",
      title: `${budget.kind === "uptime" ? "Uptime" : budget.kind === "worker" ? "Worker success rate" : "Crash-free rate"} below target`,
      evidence: `${budget.good} of ${budget.total} passed over 30 days. Target ${(budget.target * 100).toFixed(1)}%.`,
    })
  }

  for (let index = 0; index < findings.length; index += 50) {
    await db.batch(findings.slice(index, index + 50).map((finding) => db.prepare(`
      INSERT INTO insights (id, app_slug, environment, kind, subject, title, evidence, opened_at, last_seen_at)
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ? >= (SELECT completed_at FROM insight_evaluation WHERE id = 1)
      ON CONFLICT (id) DO UPDATE SET
        opened_at = CASE WHEN closed_at IS NULL THEN opened_at ELSE excluded.opened_at END,
        app_slug = excluded.app_slug,
        title = excluded.title, evidence = excluded.evidence, last_seen_at = excluded.last_seen_at, closed_at = NULL
      WHERE COALESCE(insights.closed_at, insights.last_seen_at) <= excluded.last_seen_at
    `).bind(
      finding.id, finding.app, finding.environment, finding.kind, finding.subject,
      finding.title, finding.evidence, now, now, now,
    )))
  }
  await db.batch([
    db.prepare(`
      UPDATE insights SET closed_at = ? WHERE closed_at IS NULL AND last_seen_at < ?
        AND ? >= (SELECT completed_at FROM insight_evaluation WHERE id = 1)
        AND (id NOT LIKE 'platform.%' OR id IN (SELECT value FROM json_each(?)))
    `).bind(now, now, now, JSON.stringify(platform.evaluated)),
    db.prepare("UPDATE insight_evaluation SET completed_at = MAX(completed_at, ?) WHERE id = 1").bind(now),
  ])
}

export async function listInsights(
  db: SqlDatabase, app: string | null, environment: string | null, includeClosed: boolean,
) {
  const rows = await db.prepare(`
    SELECT id, app_slug AS app, environment, kind, subject, title, evidence,
      opened_at AS openedAt, last_seen_at AS lastSeenAt, closed_at AS closedAt
    FROM insights WHERE (? IS NULL OR app_slug = ?) AND (? IS NULL OR environment = ?)
      AND (? = 1 OR closed_at IS NULL)
    ORDER BY closed_at IS NOT NULL, last_seen_at DESC, id LIMIT 200
  `).bind(app, app, environment, environment, includeClosed ? 1 : 0).all<Insight>()
  return rows.results
}
