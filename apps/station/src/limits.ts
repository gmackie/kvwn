/**
 * The limits that keep one runaway app from costing anything or crowding out the others.
 *
 * Two are enforced at the door with Cloudflare's rate-limiting binding. Those are approximate:
 * the binding counts separately in each Cloudflare location and lets a burst through while its
 * counts catch up. The other two are enforced by the queue consumer against D1 and are exact.
 */

export interface ProjectLimits {
  /** At the door: events a minute for the whole project. */
  readonly eventsPerMinute: number
  /** At the door: events a minute for one repeated error. */
  readonly issueEventsPerMinute: number
  /** Exact: events a day (UTC). Past it the project is paused until midnight. */
  readonly eventsPerDay: number
  /** Exact: raw copies kept per issue per hour. The first event of an issue is always kept. */
  readonly rawPerIssuePerHour: number
}

export const DEFAULT_LIMITS: ProjectLimits = {
  eventsPerMinute: 300,
  issueEventsPerMinute: 30,
  eventsPerDay: 5000,
  rawPerIssuePerHour: 10,
}

/**
 * The binding has one fixed limit per minute, set in wrangler.jsonc. A project's own limit is
 * applied by making each of its events use up more or fewer units of that fixed limit.
 */
export const PROJECT_LIMITER_UNITS = 6000
export const ISSUE_LIMITER_UNITS = 600

/** Units one event uses so that `perMinute` events fill a limiter of `units`. */
export function unitsPerEvent(units: number, perMinute: number): number {
  return Math.max(1, Math.round(units / Math.max(1, perMinute)))
}

/** How long an SDK is told to stop sending errors when a door limit is hit. */
export const BACKOFF_SECONDS = 60
/** How long SDKs are told to stop sending kinds of data kvwn does not keep. */
export const UNSUPPORTED_BACKOFF_SECONDS = 86_400

/** A compressed event larger than this cannot travel in one queue message and is dropped. */
export const MAX_EVENT_MESSAGE_BYTES = 120_000

export const HOUR_MS = 3_600_000
export const DAY_MS = 86_400_000
export const hourOf = (ms: number): number => Math.floor(ms / HOUR_MS) * HOUR_MS
export const dayOf = (ms: number): number => Math.floor(ms / DAY_MS) * DAY_MS
