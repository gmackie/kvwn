import { Effect } from "effect"
import { InvalidDuration } from "./errors.ts"

export interface TimeWindow {
  /** epoch ms, inclusive */
  readonly from: number
  /** epoch ms, exclusive */
  readonly to: number
}

/** Default lookback when no --since is given. */
export const DEFAULT_WINDOW_MS = 3_600_000

const UNIT_MS: Record<string, number> = {
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
}

const DURATION_RE = /^(\d+)([smhd])$/

/** `"15m" | "2h" | "1d" | "30s"` → milliseconds. Throws `InvalidDuration`. */
export const parseDuration = (input: string): number => {
  const m = DURATION_RE.exec(input.trim().toLowerCase())
  if (!m) {
    throw new InvalidDuration({
      input,
      message: `invalid duration "${input}": expected <n>s, <n>m, <n>h, or <n>d`,
    })
  }
  return Number(m[1]) * (UNIT_MS[m[2]!] ?? 0)
}

/** A duration relative to `now`, or an ISO-8601 timestamp → epoch ms. */
const parseInstant = (input: string, now: number): number => {
  const trimmed = input.trim()
  if (DURATION_RE.test(trimmed.toLowerCase())) return now - parseDuration(trimmed)
  const t = Date.parse(trimmed)
  if (Number.isNaN(t)) {
    throw new InvalidDuration({
      input,
      message: `invalid duration "${input}": expected <n>s|m|h|d (e.g. 15m) or an ISO timestamp`,
    })
  }
  return t
}

/**
 * Build a query window. `since` and `until` each accept a duration (relative to `now`) or an ISO
 * timestamp; `since` defaults to 1h ago and `until` to now. Throws `InvalidDuration`.
 */
export const parseSince = (
  since: string | undefined,
  now: number = Date.now(),
  until?: string,
): TimeWindow => {
  const from = since === undefined ? now - DEFAULT_WINDOW_MS : parseInstant(since, now)
  const to = until === undefined ? now : parseInstant(until, now)
  if (to <= from) {
    throw new InvalidDuration({
      input: `${since ?? "1h"}..${until ?? "now"}`,
      message: `--until (${until}) is before --since (${since ?? "1h"})`,
    })
  }
  return { from, to }
}

/** Effect wrapper around `parseSince` with a typed failure. */
export const parseSinceEffect = (
  since: string | undefined,
  until?: string,
  now: number = Date.now(),
): Effect.Effect<TimeWindow, InvalidDuration> =>
  Effect.try({
    try: () => parseSince(since, now, until),
    catch: (e) =>
      e instanceof InvalidDuration
        ? e
        : new InvalidDuration({ input: since ?? "", message: String(e) }),
  })
