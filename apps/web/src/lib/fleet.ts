import type { WorkerRow } from "@kvwn/core/api/schema"

/** Error rate desc (unknown rates sink to the bottom), then most recently modified first. */
export const sortFleet = (rows: ReadonlyArray<WorkerRow>): Array<WorkerRow> =>
  [...rows].sort((a, b) => {
    const ra = a.errorRate ?? -1
    const rb = b.errorRate ?? -1
    if (ra !== rb) return rb - ra
    return b.modifiedOn.localeCompare(a.modifiedOn)
  })

export const filterFleet = (rows: ReadonlyArray<WorkerRow>, query: string): Array<WorkerRow> => {
  const q = query.trim().toLowerCase()
  return q ? rows.filter((r) => r.name.toLowerCase().includes(q)) : [...rows]
}

export type Severity = "ok" | "warn" | "bad" | "unknown"

/** Thresholds shared by the Fleet badge and (later) the worker header. */
export const severity = (errorRate: number | undefined): Severity => {
  if (errorRate === undefined) return "unknown"
  if (errorRate >= 0.05) return "bad"
  if (errorRate >= 0.01) return "warn"
  return "ok"
}
