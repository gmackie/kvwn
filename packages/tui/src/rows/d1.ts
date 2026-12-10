import type { D1Stat, D1Summary } from "@kvwn/core"
import { bytes, clip, count, duration } from "../format.ts"
import type { Row, Severity } from "./row.ts"

export const D1_COLUMNS = ["NAME", "READS", "WRITES", "ROWS READ", "ROWS/Q", "P90", "SIZE"] as const

/**
 * Rows scanned per query. Past `WIDE_SCAN` a query reads far more than it returns; past
 * `VERY_WIDE_SCAN` it is almost certainly a full table scan. Calibrated against a real account,
 * where a database answering ~96k queries by reading ~304M rows — about 3.2k rows per query — is
 * the worst offender and must read as bad, not as a warning.
 */
export const WIDE_SCAN = 500
export const VERY_WIDE_SCAN = 2_500
export const SLOW_P90_MS = 50

/**
 * Rows read per query is the number worth ranking on: it is the main driver of D1 cost and the
 * signature of a missing index. A database answering a hundred thousand queries by scanning three
 * hundred million rows is doing something wrong, however fast it looks.
 */
export const rowsPerQuery = (s: D1Stat | undefined): number | undefined => {
  if (s === undefined) return undefined
  const queries = s.readQueries + s.writeQueries
  return queries === 0 ? undefined : s.rowsRead / queries
}

export const d1Severity = (s: D1Stat | undefined): { severity: Severity; reason?: string } => {
  if (s === undefined) return { severity: "unknown" }
  const scan = rowsPerQuery(s)
  if (scan !== undefined && scan >= VERY_WIDE_SCAN) {
    return {
      severity: "bad",
      reason: `${count(scan)} rows read per query — likely a missing index`,
    }
  }
  if (scan !== undefined && scan >= WIDE_SCAN) {
    return { severity: "warn", reason: `${count(scan)} rows read per query` }
  }
  if ((s.p90Ms ?? 0) >= SLOW_P90_MS) {
    return { severity: "warn", reason: `p90 query time ${duration(s.p90Ms)}` }
  }
  return { severity: "ok" }
}

export const d1Rows = (
  databases: ReadonlyArray<D1Summary>,
  stats: ReadonlyMap<string, D1Stat> | undefined,
  nameWidth = 26,
): ReadonlyArray<Row> =>
  databases.map((d): Row => {
    const s = stats?.get(d.id)
    const { severity, reason } = d1Severity(stats === undefined ? undefined : s)
    return {
      key: d.id,
      name: d.name,
      severity,
      ...(reason !== undefined ? { reason } : {}),
      cells: [
        clip(d.name, nameWidth),
        count(s?.readQueries),
        count(s?.writeQueries),
        count(s?.rowsRead),
        count(rowsPerQuery(s)),
        duration(s?.p90Ms),
        bytes(s?.sizeBytes ?? d.fileSize),
      ],
    }
  })
