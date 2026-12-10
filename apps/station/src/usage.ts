/**
 * Counting what happened to everything that arrived.
 *
 * Refusals are the case to be careful with: a device stuck in a loop can be refused thousands of
 * times a minute, and one database write per refusal would turn a free refusal into a bill. So
 * counts are added up in memory and written at most once every `FLUSH_MS`: the first count in a
 * quiet isolate schedules one write, `FLUSH_MS` later, that carries everything counted by then.
 * If an isolate is discarded before its write, those few seconds of counts are lost, which is why
 * refusal counts are described as approximate.
 */

import type { SqlDatabase, SqlStatement, WaitUntil } from "./env.ts"
import { hourOf } from "./limits.ts"
import { PRODUCTION, type Project } from "./projects.ts"

export type Outcome =
  | "accepted"
  | "rate_limited"
  | "over_quota"
  | "unsupported"
  | "invalid"
  | "too_large"
  | `client:${string}`

export const FLUSH_MS = 5_000

const pending = new Map<string, number>()
let lastFlush = 0
/** When the scheduled write is due, or 0 when none is scheduled. */
let scheduledFor = 0

/** How the scheduled write waits. Tests replace it so that they need not wait. */
export const timing = {
  wait: (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms)),
}

export function countUsage(
  project: Pick<Project, "id" | "environment">,
  at: number,
  category: string,
  outcome: Outcome,
  quantity = 1,
): void {
  if (quantity <= 0) return
  const key = `${project.id}\n${project.environment}\n${hourOf(at)}\n${category}\n${outcome}`
  pending.set(key, (pending.get(key) ?? 0) + quantity)
}

export function usageStatement(
  db: SqlDatabase,
  projectId: number,
  hour: number,
  category: string,
  outcome: string,
  quantity: number,
  environment: string,
): SqlStatement {
  if (environment !== PRODUCTION) {
    return db
      .prepare(
        `INSERT INTO environment_usage_hourly (project_id, environment, hour, category, outcome, quantity)
       VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (project_id, environment, hour, category, outcome)
       DO UPDATE SET quantity = quantity + excluded.quantity`,
      )
      .bind(projectId, environment, hour, category, outcome, quantity)
  }
  return db
    .prepare(
      "INSERT INTO usage_hourly (project_id, hour, category, outcome, quantity) VALUES (?, ?, ?, ?, ?) ON CONFLICT (project_id, hour, category, outcome) DO UPDATE SET quantity = quantity + excluded.quantity",
    )
    .bind(projectId, hour, category, outcome, quantity)
}

/** Write the pending counts if it has been long enough, or now if `force`. */
export async function flushUsage(db: SqlDatabase, now: number, force = false): Promise<void> {
  if (pending.size === 0 || (!force && now - lastFlush < FLUSH_MS)) return
  lastFlush = now
  const entries = [...pending.entries()]
  pending.clear()
  const statements = entries.map(([key, quantity]) => {
    const [projectId, environment, hour, category, outcome] = key.split("\n") as [
      string,
      string,
      string,
      string,
      string,
    ]
    return usageStatement(
      db,
      Number(projectId),
      Number(hour),
      category,
      outcome,
      quantity,
      environment,
    )
  })
  try {
    await db.batch(statements)
  } catch {
    // Put the counts back so the next flush retries them. Counting must never fail a request.
    for (const [key, quantity] of entries) pending.set(key, (pending.get(key) ?? 0) + quantity)
  }
}

/**
 * Make sure whatever is pending gets written within `FLUSH_MS`, whether or not another request
 * ever arrives. Without this, the counts from the end of a burst sat in memory until the isolate
 * was discarded: the refusals of a flood that stopped were never recorded.
 *
 * At most one write is scheduled at a time, so a flood still costs one write per `FLUSH_MS`.
 */
export function scheduleFlush(db: SqlDatabase, ctx: WaitUntil, now: number): void {
  // `scheduledFor` in the past means a scheduled write never ran (its request was cut short).
  if (pending.size === 0 || scheduledFor > now) return
  scheduledFor = now + FLUSH_MS
  ctx.waitUntil(
    timing.wait(FLUSH_MS).then(() => {
      scheduledFor = 0
      return flushUsage(db, now + FLUSH_MS, true)
    }),
  )
}

/** For tests. */
export function resetUsage(): void {
  pending.clear()
  lastFlush = 0
  scheduledFor = 0
  timing.wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
}
