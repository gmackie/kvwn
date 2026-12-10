/**
 * Telling an SDK to stop sending.
 *
 * Every Sentry SDK reads an `X-Sentry-Rate-Limits` header from any response and stops sending
 * the named categories for the given time, counting what it drops in its next client report.
 * That is far cheaper than refusing each request: the app does the dropping. The format, checked
 * against `updateRateLimits` in @sentry/core 11.14.0, is a comma-separated list of
 *
 *     <seconds>:<category>;<category>:<scope>:<reason>
 *
 * An empty category list means everything.
 */

export interface RateLimit {
  readonly seconds: number
  /** Rate-limit categories (see `dataCategory`). Empty means every category. */
  readonly categories: ReadonlyArray<string>
  readonly scope?: "organization" | "project" | "key"
  /** A short code the SDK reports back; shown to nobody but useful in a packet capture. */
  readonly reason?: string
}

export function rateLimitHeader(limits: ReadonlyArray<RateLimit>): string {
  return limits
    .map((limit) => {
      const seconds = Math.max(1, Math.ceil(limit.seconds))
      const head = `${seconds}:${limit.categories.join(";")}:${limit.scope ?? "project"}`
      return limit.reason ? `${head}:${limit.reason}` : head
    })
    .join(", ")
}

/**
 * Categories kvwn accepts and does nothing with. Naming them in every response makes SDKs stop
 * sending them at all. `transaction` is added by the caller when the project drops transactions.
 */
export const UNSUPPORTED_CATEGORIES: ReadonlyArray<string> = [
  "replay",
  "profile",
  "attachment",
  "span",
  "log_item",
  "log_byte",
  "trace_metric",
  "feedback",
  "security",
]

/** Item types that produce the categories above, plus transactions when a project drops them. */
export function isDroppedItem(type: string, dropTransactions: boolean): boolean {
  if (type === "transaction") return dropTransactions
  return !HANDLED_ITEMS.has(type)
}

/** Item types kvwn does something with. Everything else is counted and dropped. */
export const HANDLED_ITEMS: ReadonlySet<string> = new Set([
  "event",
  "session",
  "sessions",
  "client_report",
  "transaction",
])
