/** What every pane produces: plain data, so rendering is separable from fetching. */
export type Severity = "ok" | "warn" | "bad" | "unknown"

export interface Row {
  /** Stable identity for selection across refreshes — never the array index. */
  readonly key: string
  readonly name: string
  readonly cells: ReadonlyArray<string>
  readonly severity: Severity
  /** Why the row is not `ok`, shown in the detail line. */
  readonly reason?: string | undefined
}

const ORDER: Record<Severity, number> = { bad: 0, warn: 1, unknown: 2, ok: 3 }

/** Worst first, then by name, so the thing to look at is always on top and never jumps. */
export const bySeverity = (rows: ReadonlyArray<Row>): ReadonlyArray<Row> =>
  [...rows].sort((a, b) => {
    const d = ORDER[a.severity] - ORDER[b.severity]
    return d !== 0 ? d : a.name.localeCompare(b.name)
  })

export const filterByName = (rows: ReadonlyArray<Row>, query: string): ReadonlyArray<Row> => {
  const q = query.trim().toLowerCase()
  return q ? rows.filter((r) => r.name.toLowerCase().includes(q)) : rows
}
