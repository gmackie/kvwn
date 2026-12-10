/**
 * The shared table body: a header row, severity-marked rows, and a selection cursor.
 *
 * Column widths come from the visible rows only, so one wide name far down a long list does not
 * stretch every column on screen.
 */
import type { ReactNode } from "react"
import { columnWidths, headerLine, rowLine, windowFor } from "../rows/layout.ts"
import type { Row } from "../rows/row.ts"
import { fgProp, palette, severityColor, severityMark } from "../theme.ts"

export { columnWidths, windowFor } from "../rows/layout.ts"

export interface TableProps {
  readonly columns: ReadonlyArray<string>
  readonly rows: ReadonlyArray<Row>
  /** `-1` when this table does not have focus, so nothing is highlighted. */
  readonly cursor: number
  readonly focused: boolean
  /** Body rows to draw, excluding the header. */
  readonly height: number
  /** A click on a row, by its index in `rows`. */
  readonly onRowClick?: ((index: number) => void) | undefined
}

export const Table = ({
  columns,
  rows,
  cursor,
  focused,
  height,
  onRowClick,
}: TableProps): ReactNode => {
  const widths = columnWidths(columns, rows)
  const { start, end } = windowFor(cursor, rows.length, height)
  const visible = rows.slice(start, end)
  const hidden = rows.length - visible.length

  return (
    <box flexDirection="column">
      <text fg={palette.dim} height={1} wrapMode="none">
        {headerLine(columns, widths)}
      </text>
      {visible.map((r, i) => {
        const selected = focused && start + i === cursor
        return (
          <text
            key={r.key}
            height={1}
            wrapMode="none"
            {...(onRowClick ? { onMouseDown: () => onRowClick(start + i) } : {})}
            {...(selected
              ? { fg: palette.selectionFg, bg: palette.selectionBg }
              : fgProp(severityColor(r.severity)))}
          >
            {rowLine(r, widths, severityMark(r.severity))}
          </text>
        )
      })}
      {hidden > 0 ? (
        <text fg={palette.dim} height={1}>
          {`  … ${hidden} more`}
        </text>
      ) : null}
    </box>
  )
}
