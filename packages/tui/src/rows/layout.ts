/**
 * Layout arithmetic shared by the screen and the text renderer. Pure, and free of any UI import,
 * so `--once` output can be produced with no terminal library loaded at all.
 */
import type { Row } from "./row.ts"

export const columnWidths = (
  columns: ReadonlyArray<string>,
  rows: ReadonlyArray<Row>,
): ReadonlyArray<number> =>
  columns.map((c, i) => Math.max(c.length, ...rows.map((r) => (r.cells[i] ?? "").length), 0))

/** Keep the cursor inside the window, scrolling only when it would otherwise leave. */
export const windowFor = (
  cursor: number,
  length: number,
  height: number,
): { readonly start: number; readonly end: number } => {
  if (height <= 0 || length === 0) return { start: 0, end: 0 }
  if (length <= height) return { start: 0, end: length }
  const half = Math.floor(height / 2)
  const start = Math.max(0, Math.min(length - height, Math.max(0, cursor) - half))
  return { start, end: start + height }
}

export const pad = (s: string, width: number) => s.padEnd(width)

/** One table row as text: mark, then cells padded to their column widths. */
export const rowLine = (row: Row, widths: ReadonlyArray<number>, mark: string) =>
  `${mark} ${row.cells.map((c, i) => pad(c, widths[i] ?? 0)).join("  ")}`

export const headerLine = (columns: ReadonlyArray<string>, widths: ReadonlyArray<number>) =>
  `  ${columns.map((c, i) => pad(c, widths[i] ?? 0)).join("  ")}`
