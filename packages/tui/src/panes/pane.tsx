/**
 * One pane: a bordered box whose title names it and counts its rows, holding its table or the
 * reason it has none.
 *
 * Named `PaneView` because `Pane` already means *which* pane has focus, in `keys.ts`.
 *
 * A pane that could not load says so and names the fix. It never renders as an empty table, which
 * would read as "nothing is wrong" when the truth is "we could not look".
 */
import type { ReactNode } from "react"
import type { Row } from "../rows/row.ts"
import type { PaneFailure } from "../snapshot.ts"
import { palette } from "../theme.ts"
import { Table } from "./table.tsx"

export interface PaneViewProps {
  readonly title: string
  readonly count: number | undefined
  readonly columns: ReadonlyArray<string>
  readonly rows: ReadonlyArray<Row>
  readonly cursor: number
  readonly focused: boolean
  /** Body rows available inside the border. */
  readonly height: number
  /** Flex weight when expanded; the focused pane gets more of the screen. */
  readonly grow: number
  /** The pane could not be loaded at all. */
  readonly failure: PaneFailure | undefined
  /** The list loaded but its statistics did not. */
  readonly degraded: PaneFailure | undefined
  readonly collapsed: boolean
  readonly onFocus?: (() => void) | undefined
  readonly onRowClick?: ((index: number) => void) | undefined
}

export const PaneView = ({
  title,
  count,
  columns,
  rows,
  cursor,
  focused,
  height,
  grow,
  failure,
  degraded,
  collapsed,
  onFocus,
  onRowClick,
}: PaneViewProps): ReactNode => {
  const frame = {
    border: true as const,
    borderStyle: "rounded" as const,
    title: count !== undefined ? `${title} ${count}` : title,
    titleColor: focused ? palette.accent : palette.dim,
    borderColor: focused ? palette.accent : palette.unknown,
    flexDirection: "column" as const,
    width: "100%" as const,
    // exactOptionalPropertyTypes: an explicit `undefined` is not the same as omitting the prop.
    ...(onFocus ? { onMouseDown: onFocus } : {}),
  }

  if (failure) {
    return (
      <box {...frame} height={4}>
        <text fg={palette.bad} height={1} wrapMode="none">{`unavailable: ${failure.message}`}</text>
        <text fg={palette.dim} height={1} wrapMode="none">{`fix: ${failure.fix}`}</text>
      </box>
    )
  }

  if (collapsed) {
    const worst = rows.find((r) => r.severity === "bad") ?? rows.find((r) => r.severity === "warn")
    return (
      <box {...frame} height={3}>
        <text fg={worst ? palette.warn : palette.dim} height={1} wrapMode="none">
          {worst
            ? `${worst.name}: ${worst.reason ?? "needs attention"}`
            : "nothing needs attention"}
        </text>
      </box>
    )
  }

  return (
    <box {...frame} flexGrow={grow} flexShrink={1} minHeight={4}>
      {degraded ? (
        <text fg={palette.warn} height={1} wrapMode="none">
          {`statistics unavailable: ${degraded.fix}`}
        </text>
      ) : null}
      <Table
        columns={columns}
        rows={rows}
        cursor={cursor}
        focused={focused}
        height={Math.max(1, height - (degraded ? 1 : 0))}
        {...(onRowClick ? { onRowClick } : {})}
      />
    </box>
  )
}
