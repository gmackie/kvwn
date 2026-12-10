/**
 * Release health: turning session updates into counts.
 *
 * A phone or browser sends a `session` item when a session starts (`init: true`) and again when
 * it ends or goes wrong. A server sends `sessions`: counts it has already added up per minute.
 * kvwn never stores a session. Each update becomes a handful of numbers to add to the hour the
 * session started in, for its release and environment.
 *
 * The crash-free rate is `1 - crashed / started`. `errored` counts sessions that ended having
 * seen at least one error; it is approximate, because an SDK may report the same session's
 * errors in more than one update and kvwn does not remember sessions to de-duplicate them.
 */

import { isRecord } from "./envelope.ts"
import { timestampMs } from "./event.ts"

export interface SessionCounts {
  /** Start of the hour the sessions started in, in milliseconds since the epoch. */
  readonly hour: number
  readonly release: string
  readonly environment: string
  readonly started: number
  readonly exited: number
  readonly errored: number
  readonly crashed: number
  readonly abnormal: number
}

const HOUR_MS = 3_600_000
const MAX_COUNT = 1_000_000

const count = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.min(Math.trunc(value), MAX_COUNT)
    : 0

function attrsOf(
  payload: Record<string, unknown>,
): { release: string; environment: string } | undefined {
  const attrs = isRecord(payload.attrs) ? payload.attrs : undefined
  const release = typeof attrs?.release === "string" ? attrs.release.slice(0, 200) : ""
  // A session without a release cannot be attributed to anything, so it is not counted.
  if (release === "") return undefined
  const environment =
    typeof attrs?.environment === "string" && attrs.environment !== ""
      ? attrs.environment.slice(0, 64)
      : "production"
  return { release, environment }
}

function hourOf(value: unknown, now: number): number {
  const ms = timestampMs(value)
  const sane = ms !== undefined && ms <= now + HOUR_MS && ms >= now - 30 * 24 * HOUR_MS ? ms : now
  return Math.floor(sane / HOUR_MS) * HOUR_MS
}

/** Counts for one `session` item (a single session's update). */
export function sessionCounts(payload: unknown, now: number): SessionCounts[] {
  if (!isRecord(payload)) return []
  const attrs = attrsOf(payload)
  if (!attrs) return []
  const status = typeof payload.status === "string" ? payload.status : "ok"
  const ended = status !== "ok"
  const counts: SessionCounts = {
    hour: hourOf(payload.started, now),
    ...attrs,
    started: payload.init === true ? 1 : 0,
    exited: status === "exited" ? 1 : 0,
    errored: ended && status !== "crashed" && count(payload.errors) > 0 ? 1 : 0,
    crashed: status === "crashed" ? 1 : 0,
    abnormal: status === "abnormal" ? 1 : 0,
  }
  const nothing =
    counts.started + counts.exited + counts.errored + counts.crashed + counts.abnormal === 0
  return nothing ? [] : [counts]
}

/** Counts for one `sessions` item (a server's pre-added buckets). */
export function aggregateSessionCounts(payload: unknown, now: number): SessionCounts[] {
  if (!isRecord(payload) || !Array.isArray(payload.aggregates)) return []
  const attrs = attrsOf(payload)
  if (!attrs) return []
  const byHour = new Map<number, SessionCounts>()
  for (const bucket of payload.aggregates.slice(0, 1000)) {
    if (!isRecord(bucket)) continue
    const hour = hourOf(bucket.started, now)
    const exited = count(bucket.exited)
    const errored = count(bucket.errored)
    const crashed = count(bucket.crashed)
    const abnormal = count(bucket.abnormal)
    const previous = byHour.get(hour)
    byHour.set(hour, {
      hour,
      ...attrs,
      // In this format `exited` means "ended healthy", so the four add up to every session.
      started: (previous?.started ?? 0) + exited + errored + crashed + abnormal,
      exited: (previous?.exited ?? 0) + exited,
      errored: (previous?.errored ?? 0) + errored,
      crashed: (previous?.crashed ?? 0) + crashed,
      abnormal: (previous?.abnormal ?? 0) + abnormal,
    })
  }
  return [...byHour.values()].filter((c) => c.started > 0)
}

export interface DiscardedCount {
  readonly reason: string
  readonly category: string
  readonly quantity: number
}

/**
 * What an SDK says it threw away itself (`client_report` item): events dropped because the
 * server asked it to back off, because of sampling, or because its queue was full. Without
 * these, a rate-limited app would look quieter than it is.
 */
export function clientReportCounts(payload: unknown): DiscardedCount[] {
  if (!isRecord(payload) || !Array.isArray(payload.discarded_events)) return []
  const out: DiscardedCount[] = []
  for (const entry of payload.discarded_events.slice(0, 100)) {
    if (!isRecord(entry)) continue
    const quantity = count(entry.quantity)
    if (quantity === 0 || typeof entry.reason !== "string" || typeof entry.category !== "string") {
      continue
    }
    out.push({ reason: entry.reason.slice(0, 40), category: entry.category.slice(0, 40), quantity })
  }
  return out
}
