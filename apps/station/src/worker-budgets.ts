import type { SqlDatabase } from "./env.ts"
import { HOUR_MS } from "./limits.ts"
import { WORKER_ERROR_BUDGET, settledWorkerHour } from "./worker-metrics.ts"

const minimumInvocations = 200
const minimumErrors = 3
const fastRate = 14.4 * WORKER_ERROR_BUDGET
const slowRate = 6 * WORKER_ERROR_BUDGET

const burnWindows = `
  WITH periods AS (
    SELECT ? AS latest_hour, ? AS earliest_hour, ? AS evaluated_at
  ), samples AS (
    SELECT p.app_slug, b.script, periods.latest_hour, periods.evaluated_at,
      COUNT(*) AS hours,
      SUM(CASE WHEN m.hour = periods.latest_hour THEN m.requests ELSE 0 END) AS fast_requests,
      SUM(CASE WHEN m.hour = periods.latest_hour THEN m.errors ELSE 0 END) AS fast_errors,
      SUM(m.requests) AS slow_requests, SUM(m.errors) AS slow_errors
    FROM worker_metrics_bindings b JOIN projects p ON p.id = b.project_id
    JOIN app_environments e ON e.app_slug = p.app_slug AND e.environment = b.environment
    CROSS JOIN periods
    JOIN worker_hourly m ON m.script = b.script AND m.hour BETWEEN periods.earliest_hour AND periods.latest_hour
    WHERE b.environment = 'production'
    GROUP BY b.script
  ), rates AS (
    SELECT samples.*, fast_requests >= ${minimumInvocations} AS fast_measurable,
      hours = 6 AND slow_requests >= ${minimumInvocations} AS slow_measurable,
      fast_errors / NULLIF(fast_requests, 0) AS fast_rate,
      slow_errors / NULLIF(slow_requests, 0) AS slow_rate
    FROM samples
  ), burns AS (
    SELECT rates.*, COALESCE(s.active_window, 0) AS previous_window,
      fast_measurable AND fast_errors >= ${minimumErrors} AND fast_rate >= ? AS fast_burn,
      slow_measurable AND slow_errors >= ${minimumErrors} AND slow_rate >= ? AS slow_burn
    FROM rates LEFT JOIN worker_burn_state s ON s.script = rates.script
    WHERE (fast_measurable OR slow_measurable) AND (s.hour IS NULL OR s.hour < rates.latest_hour)
  )
`

export async function evaluateWorkerBurn(db: SqlDatabase, now: number): Promise<void> {
  const latest = settledWorkerHour(now)
  const params = [latest, latest - 5 * HOUR_MS, now, fastRate, slowRate]
  // The outbox insert and the episode state advance together so retries cannot lose or repeat an alert.
  await db.batch([
    db.prepare(`${burnWindows}
      INSERT OR IGNORE INTO alert_outbox (id, app_slug, environment, kind, reference, created_at)
      SELECT 'worker.budget-burn/' || script || '/' || latest_hour, app_slug, 'production', 'worker.budget-burn',
        script || ' · ' || CASE WHEN fast_burn
          THEN printf('1h: %g/%g invocations failed (%.2f%%)', fast_errors, fast_requests, 100 * fast_rate)
          ELSE printf('6h: %g/%g invocations failed (%.2f%%)', slow_errors, slow_requests, 100 * slow_rate)
        END, evaluated_at
      FROM burns WHERE previous_window = 0 AND (fast_burn OR slow_burn)
    `).bind(...params),
    db.prepare(`${burnWindows}
      INSERT INTO worker_burn_state (script, hour, active_window)
      SELECT script, latest_hour, CASE
        WHEN slow_burn OR (previous_window = 6 AND NOT slow_measurable) THEN 6
        WHEN fast_burn OR (previous_window = 1 AND NOT fast_measurable) THEN 1
        ELSE 0
      END
      FROM burns WHERE 1
      ON CONFLICT (script) DO UPDATE SET hour = excluded.hour, active_window = excluded.active_window
    `).bind(...params),
  ])
}
