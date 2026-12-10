import type { QueueBacklog, QueueStat, QueueSummary } from "@kvwn/core"
import { clip, count, duration } from "../format.ts"
import type { Row, Severity } from "./row.ts"

export const QUEUE_COLUMNS = ["NAME", "BACKLOG", "LAG", "RETRY", "DLQ", "CONS"] as const

/** A backlog this deep is worth looking at even when it is draining. */
export const DEEP_BACKLOG = 1000
/** Messages waiting this long mean consumers are not keeping up. */
export const SLOW_LAG_MS = 60_000
/** The oldest message has waited this long: something is not draining, however short the queue. */
export const STALE_MESSAGE_MS = 10 * 60_000

export interface QueueSeverity {
  readonly severity: Severity
  readonly reason: string | undefined
}

/**
 * A queue with messages and no consumer is the worst case: nothing will ever drain it. Anything
 * dead-lettered is next, then depth and lag.
 */
/**
 * A queue with messages and no consumer is the worst case: nothing will ever drain it. Anything
 * dead-lettered is next, then lag, how long the oldest message has waited, and depth.
 *
 * `backlog` is the exact point-in-time figure when the host fetched one. It wins over the sampled
 * `stat.backlogMessages`, which lags and — for a queue with no traffic in the window — is absent
 * entirely. Without it, most quiet queues could only ever be "unknown".
 */
export const queueSeverity = (
  queue: QueueSummary,
  stat: QueueStat | undefined,
  backlog: QueueBacklog | undefined,
  now: number,
): QueueSeverity => {
  const waiting = backlog?.count ?? stat?.backlogMessages ?? 0
  if (queue.consumers.length === 0 && waiting > 0) {
    return { severity: "bad", reason: "messages waiting with no consumer attached" }
  }
  if ((stat?.dlq ?? 0) > 0) {
    return { severity: "bad", reason: `${count(stat?.dlq)} messages dead-lettered` }
  }
  if ((stat?.lagMs ?? 0) >= SLOW_LAG_MS) {
    return { severity: "warn", reason: `messages waiting ${duration(stat?.lagMs)} before delivery` }
  }
  const oldestAge =
    backlog?.oldestMessageMs !== undefined ? now - backlog.oldestMessageMs : undefined
  if (oldestAge !== undefined && oldestAge >= STALE_MESSAGE_MS) {
    return { severity: "warn", reason: `oldest message waiting ${duration(oldestAge)}` }
  }
  if (waiting >= DEEP_BACKLOG) {
    return { severity: "warn", reason: `${count(waiting)} messages queued` }
  }
  if (stat === undefined && backlog === undefined) return { severity: "unknown", reason: undefined }
  return { severity: "ok", reason: undefined }
}

export const queueRows = (
  queues: ReadonlyArray<QueueSummary>,
  stats: ReadonlyMap<string, QueueStat> | undefined,
  /** Exact point-in-time backlogs, by queue id, when the host fetched them. */
  backlogs?: ReadonlyMap<string, QueueBacklog>,
  now: number = Date.now(),
  nameWidth = 24,
): ReadonlyArray<Row> =>
  queues.map((q): Row => {
    const s = stats?.get(q.id)
    const exact = backlogs?.get(q.id)
    const { severity, reason } = queueSeverity(q, s, exact, now)
    const waiting = exact?.count ?? s?.backlogMessages
    return {
      key: q.id,
      name: q.name,
      severity,
      ...(reason !== undefined ? { reason } : {}),
      cells: [
        clip(q.name, nameWidth),
        count(waiting),
        duration(s?.lagMs),
        count(s?.retries),
        count(s?.dlq),
        String(q.consumers.length),
      ],
    }
  })
