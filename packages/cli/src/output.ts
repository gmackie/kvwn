/** Rendering helpers shared by all commands. Pure, so they are unit-testable. */

import type { Trigger } from "@kvwn/core"

export type Cell = string | number | boolean | null | undefined

export const renderTable = (
  headers: ReadonlyArray<string>,
  rows: ReadonlyArray<ReadonlyArray<Cell>>,
): string => {
  const fmt = (c: Cell) => (c === null || c === undefined ? "-" : String(c))
  const all = [headers.map(String), ...rows.map((r) => r.map(fmt))]
  const widths = headers.map((_, i) => Math.max(...all.map((r) => (r[i] ?? "").length)))
  const line = (r: ReadonlyArray<string>) =>
    r
      .map((c, i) => c.padEnd(widths[i] ?? 0))
      .join("  ")
      .trimEnd()
  return [line(all[0]!), ...all.slice(1).map(line)].join("\n")
}

export const relativeTime = (iso: string | undefined, now: Date = new Date()): string => {
  if (!iso) return "-"
  const t = Date.parse(iso)
  if (Number.isNaN(t)) return iso
  const s = Math.max(0, Math.floor((now.getTime() - t) / 1000))
  if (s < 60) return `${s}s ago`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ago`
  const h = Math.floor(m / 60)
  if (h < 48) return `${h}h ago`
  const d = Math.floor(h / 24)
  return `${d}d ago`
}

export const toJson = (value: unknown): string => JSON.stringify(value, null, 2)

export const truncate = (s: string, max: number): string =>
  s.length <= max ? s : `${s.slice(0, max - 1)}…`

/** `HH:MM:SS` (UTC) from an ISO timestamp. */
export const timeOfDay = (iso: string): string => {
  const t = Date.parse(iso)
  return Number.isNaN(t) ? iso : new Date(t).toISOString().slice(11, 19)
}

/** Human label for an invocation trigger: `GET /path`, `cron <expr>`, `queue <name>`, … */
export const triggerLabel = (trigger: Trigger): string => {
  switch (trigger.type) {
    case "fetch":
      return `${trigger.method ?? "?"} ${trigger.path ?? trigger.url ?? "/"}`
    case "scheduled":
      return `cron ${trigger.cron ?? ""}`.trimEnd()
    case "queue":
      return `queue ${trigger.queue ?? ""}`.trimEnd()
    case "rpc":
      return `rpc ${trigger.rpcMethod ?? ""}`.trimEnd()
    default:
      return trigger.type
  }
}

/** console.log arguments on one line, JSON for non-strings, capped in length. */
export const formatLogArgs = (args: ReadonlyArray<unknown>, max = 240): string => {
  const text = args
    .map((a) => {
      if (typeof a === "string") return a
      try {
        return JSON.stringify(a)
      } catch {
        return String(a)
      }
    })
    .join(" ")
    .replace(/s*\ns*/g, " ")
  return truncate(text, max)
}
