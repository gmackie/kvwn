import type { FleetStat, WorkerSummary } from "@kvwn/core"
import { clip, count, duration, percent } from "../format.ts"
import type { Row, Severity } from "./row.ts"

export const WORKER_COLUMNS = ["NAME", "REQ", "ERR", "ERR%", "P99"] as const

/** The same thresholds the web UI uses, so the two never disagree about what is red. */
export const workerSeverity = (errorRate: number | undefined): Severity => {
  if (errorRate === undefined) return "unknown"
  if (errorRate >= 0.05) return "bad"
  if (errorRate >= 0.01) return "warn"
  return "ok"
}

export const errorRate = (s: FleetStat | undefined): number | undefined =>
  s === undefined || s.requests === 0 ? undefined : s.errors / s.requests

export const workerRows = (
  workers: ReadonlyArray<WorkerSummary>,
  stats: ReadonlyMap<string, FleetStat> | undefined,
  nameWidth = 28,
): ReadonlyArray<Row> =>
  workers.map((w): Row => {
    const s = stats?.get(w.name)
    const rate = errorRate(s)
    const severity = stats === undefined ? "unknown" : workerSeverity(rate)
    return {
      key: w.name,
      name: w.name,
      severity,
      ...(severity === "bad" || severity === "warn"
        ? { reason: `${s?.errors ?? 0} of ${count(s?.requests)} requests failed` }
        : {}),
      cells: [
        clip(w.name, nameWidth),
        count(s?.requests),
        count(s?.errors),
        percent(rate),
        duration(s?.p99Ms),
      ],
    }
  })
