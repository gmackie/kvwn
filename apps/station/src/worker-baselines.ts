import type { Insight, WorkerMetricsBinding } from "./api-types.ts"
import type { SqlDatabase } from "./env.ts"
import { DAY_MS } from "./limits.ts"
import { WORKER_ERROR_BUDGET, settledWorkerHour } from "./worker-metrics.ts"

const week = 7 * DAY_MS
const minimumInvocations = 200
type Sample = Pick<WorkerMetricsBinding, "script" | "app" | "environment"> & {
  hour: number
  requests: number
  errors: number
  wallP95Us: number | null
}

export async function workerBaselineFindings(db: SqlDatabase, now: number) {
  const hour = settledWorkerHour(now)
  const { results } = await db.prepare(`
    SELECT b.script, p.app_slug AS app, b.environment,
      m.hour, m.requests, m.errors, m.wall_p95_us AS wallP95Us
    FROM worker_hourly m JOIN worker_metrics_bindings b ON b.script = m.script
    JOIN projects p ON p.id = b.project_id
    JOIN app_environments e ON e.app_slug = p.app_slug AND e.environment = b.environment
    WHERE m.hour IN (?, ?, ?, ?, ?) AND m.requests >= ?
    ORDER BY b.script, m.hour DESC
  `).bind(hour, hour - week, hour - 2 * week, hour - 3 * week, hour - 4 * week, minimumInvocations).all<Sample>()

  const byScript = new Map<string, Sample[]>()
  for (const row of results) {
    const samples = byScript.get(row.script)
    if (samples) samples.push(row)
    else byScript.set(row.script, [row])
  }
  const findings: Omit<Insight, "openedAt" | "lastSeenAt" | "closedAt">[] = []
  for (const [current, ...history] of byScript.values()) {
    if (current?.hour !== hour || history.length < 2) continue
    const { app, environment, script: subject, requests, errors, wallP95Us } = current

    const baselineErrors = history.reduce((sum, row) => sum + row.errors, 0)
    const baselineRequests = history.reduce((sum, row) => sum + row.requests, 0)
    const errorRate = errors / requests
    const baselineRate = baselineErrors / baselineRequests
    const comparison = "Compared with the same UTC hour in previous weeks."
    if (errors >= 5 && errorRate >= 2 * Math.max(WORKER_ERROR_BUDGET, baselineRate)) {
      findings.push({
        id: `baseline.worker-errors/${subject}/${environment}`,
        app, environment, subject, kind: "objective",
        title: "Worker invocation errors above baseline",
        evidence: `${(100 * errorRate).toFixed(2)}% vs ${(100 * baselineRate).toFixed(2)}%. ${comparison}`,
      })
    }

    const wallTimes = history.flatMap((row) =>
      row.wallP95Us !== null && row.wallP95Us > 0 ? [row.wallP95Us] : []).sort((a, b) => a - b)
    if (wallP95Us === null || wallTimes.length < 2) continue
    const left = wallTimes[Math.floor((wallTimes.length - 1) / 2)]!
    const right = wallTimes[Math.floor(wallTimes.length / 2)]!
    const baselineWall = (left + right) / 2
    if (wallP95Us >= 1.5 * baselineWall) {
      findings.push({
        id: `baseline.worker-wall-time/${subject}/${environment}`,
        app, environment, subject, kind: "objective",
        title: "Worker wall time above baseline",
        evidence: `${(wallP95Us / 1000).toFixed(1)} ms p95 vs ${(baselineWall / 1000).toFixed(1)} ms. ${comparison}`,
      })
    }
  }
  return findings
}
