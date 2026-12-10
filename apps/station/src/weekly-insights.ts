import type { SqlDatabase } from "./env.ts"
import { DAY_MS, hourOf } from "./limits.ts"

const digestHour = 14
const maxFindings = 12

export async function queueWeeklyInsights(db: SqlDatabase, now: number): Promise<void> {
  const date = new Date(now)
  if (date.getUTCDay() !== 1 || date.getUTCHours() < digestHour) return
  const week = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), digestHour)
  const id = `insight.weekly/${week}`
  const queued = await db.prepare("SELECT 1 FROM alert_outbox WHERE id = ?").bind(id).first()
  if (queued) return

  const [counts, { results }] = await Promise.all([
    db.prepare(`
      SELECT COUNT(*) FILTER (WHERE closed_at IS NULL) AS open,
        COUNT(*) FILTER (WHERE closed_at >= ? AND closed_at < ?) AS closed
      FROM insights WHERE environment = 'production'
    `).bind(week - 7 * DAY_MS, hourOf(now)).first<{ open: number; closed: number }>(),
    db.prepare(`
      SELECT app_slug AS app, subject, title, evidence FROM insights
      WHERE environment = 'production' AND closed_at IS NULL
      ORDER BY CASE kind WHEN 'objective' THEN 0 WHEN 'quota' THEN 1 ELSE 2 END, opened_at, id
      LIMIT ?
    `).bind(maxFindings).all<{ app: string; subject: string; title: string; evidence: string }>(),
  ])
  if (!counts || (counts.open === 0 && counts.closed === 0)) return

  const lines = [
    `${counts.open} open production finding${counts.open === 1 ? "" : "s"} · ${counts.closed} closed in the last seven days`,
    ...results.map((row) => `${row.app}/${row.subject} · ${row.title}\n  ${row.evidence}`),
  ]
  if (counts.open > results.length) lines.push(`${counts.open - results.length} more on the insights page`)
  // The report is sent once for the fleet. It has no app-specific delivery budget.
  await db.prepare(`
    INSERT OR IGNORE INTO alert_outbox (id, app_slug, environment, kind, reference, created_at)
    VALUES (?, '', 'production', 'insight.weekly', ?, ?)
  `).bind(id, lines.join("\n\n"), now).run()
}
