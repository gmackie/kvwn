import type { Severity } from "@kvwn/core/api/schema"

/**
 * Severity arrives from the server, decided by the terminal monitor's own rules. The web UI only
 * orders and filters by it, so the two surfaces cannot disagree about what is red.
 */
const ORDER: Record<Severity, number> = { bad: 0, warn: 1, unknown: 2, ok: 3 }

/** Worst first, then by name, so the thing to look at is on top and rows do not jump. */
export const sortBySeverity = <T extends { readonly severity: Severity; readonly name: string }>(
  rows: ReadonlyArray<T>,
): Array<T> =>
  [...rows].sort((a, b) => {
    const d = ORDER[a.severity] - ORDER[b.severity]
    return d !== 0 ? d : a.name.localeCompare(b.name)
  })

export const filterByName = <T extends { readonly name: string }>(
  rows: ReadonlyArray<T>,
  query: string,
): Array<T> => {
  const q = query.trim().toLowerCase()
  return q ? rows.filter((r) => r.name.toLowerCase().includes(q)) : [...rows]
}
