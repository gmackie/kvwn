/**
 * The monitor screen: a header, three panes, and a footer of keys.
 *
 * This component is pure with respect to fetching — it is handed a snapshot and renders it. The
 * refresh loop lives in the command, so the same tree renders under the test renderer. (`--once`
 * does not use it at all: see `text.ts`, which needs no terminal library.)
 */
import type { ReactNode } from "react"
import type { DetailResult } from "./detail.ts"
import { duration } from "./format.ts"
import type { Pane as PaneId } from "./keys.ts"
import { DetailView } from "./panes/detail.tsx"
import { PaneView } from "./panes/pane.tsx"
import type { Snapshot } from "./snapshot.ts"
import { palette } from "./theme.ts"
import { type AppState, type TailView, viewsFor } from "./views.ts"

export type { AppState, DetailSelection, PaneContent, TailView } from "./views.ts"
export { initialState, viewsFor } from "./views.ts"

export interface AppProps {
  readonly snapshot: Snapshot
  readonly state: AppState
  readonly now: number
  readonly account: string
  readonly refreshMs: number
  /** Terminal height; panes share what is left after the chrome. */
  readonly rows?: number | undefined
  readonly refreshing?: boolean | undefined
  /** The fetched detail for `state.detail`, once the host has it. */
  readonly detail?: DetailResult | undefined
  /** Render this pane alone — `--once --pane`, where focus would be invisible. */
  readonly only?: PaneId | undefined
  /** The live tail for the open worker detail, when one is running. */
  readonly tail?: TailView | undefined
  /** A click on a pane's frame or one of its rows. */
  readonly onFocusPane?: ((pane: PaneId) => void) | undefined
  readonly onRowClick?: ((pane: PaneId, index: number) => void) | undefined
}

/** Flex weight per pane: the focused one gets half the screen, the other two share the rest. */
export const growFor = (focused: boolean) => (focused ? 2 : 1)

/**
 * Body rows each expanded pane can window by, from the terminal height. Flex decides the real
 * heights; this keeps the cursor window in step with them closely enough that the cursor never
 * scrolls out of view.
 */
export const bodyRows = (rows: number, chrome: number, focusedPane: boolean): number => {
  const borders = 3 * 2
  const available = Math.max(0, rows - chrome - borders)
  const weight = focusedPane ? 2 : 1
  return Math.max(1, Math.floor((available * weight) / 4) - 1)
}

const HELP_SHORT = "[w]orkers [q]ueues [d]1 · / filter · enter open · ? help · Q quit"
const HELP_DETAIL = "esc back · t live tail · r refresh · ? help · Q quit"
const HELP_FULL =
  "w/q/d jump to pane · tab/shift-tab cycle · j/k or arrows move · g/G top/bottom · " +
  "pgup/pgdn page · / filter (esc cancels, enter keeps) · enter open · r refresh now · " +
  "t live tail (workers) · ? hide help · Q or ctrl-c quit"

/**
 * Below this many terminal rows, only the focused pane gets a table and the others collapse to a
 * one-line summary. Three tables at once is unreadable on a short terminal.
 */
export const COLLAPSE_BELOW_ROWS = 40

export const App = ({
  snapshot,
  state,
  now,
  account,
  refreshMs,
  rows = 40,
  refreshing = false,
  detail,
  only,
  tail,
  onFocusPane,
  onRowClick,
}: AppProps): ReactNode => {
  const views = viewsFor(snapshot, state.filter)
  const collapse = rows < COLLAPSE_BELOW_ROWS
  const chrome = 2 + (state.filtering || state.filter ? 1 : 0)
  const age = duration(Math.max(0, now - snapshot.at))
  const panes: ReadonlyArray<PaneId> = state.detail
    ? []
    : only
      ? [only]
      : ["workers", "queues", "d1"]
  // When collapsed, the two unfocused panes take 3 rows each; the focused one gets the rest.
  const focusedCollapsedRows = Math.max(1, rows - chrome - 2 * 3 - 2 - 1)

  return (
    <box flexDirection="column" width="100%" height="100%">
      <text height={1} wrapMode="none">
        <b>
          <span fg={palette.brand}>kvwn monitor</span>
        </b>
        <span fg={palette.dim}>
          {`  account ${account}  window ${duration(snapshot.window.to - snapshot.window.from)}` +
            `  updated ${age} ago${refreshing ? "  \u27f3" : ""}  every ${duration(refreshMs)}`}
        </span>
      </text>
      {state.detail ? (
        <DetailView
          selection={state.detail}
          result={detail}
          now={now}
          // The fields above the tail take about this much; the rest is tail.
          maxTailLines={Math.max(3, rows - 18)}
          {...(tail ? { tail } : {})}
        />
      ) : null}
      {panes.map((id) => {
        const focused = state.pane === id
        const collapsed = collapse && !focused && only === undefined
        return (
          <PaneView
            key={id}
            title={views[id].title}
            count={views[id].count}
            columns={views[id].columns}
            rows={views[id].rows}
            cursor={focused ? state.cursor : -1}
            focused={focused}
            height={
              only !== undefined
                ? Math.max(1, rows - chrome - 2 - 1)
                : collapse
                  ? focusedCollapsedRows
                  : bodyRows(rows, chrome, focused)
            }
            grow={only !== undefined ? 1 : growFor(focused)}
            failure={views[id].failure}
            degraded={views[id].degraded}
            collapsed={collapsed}
            {...(onFocusPane ? { onFocus: () => onFocusPane(id) } : {})}
            {...(onRowClick ? { onRowClick: (index: number) => onRowClick(id, index) } : {})}
          />
        )
      })}
      {state.filtering || state.filter ? (
        <text height={1} wrapMode="none">
          <span fg={palette.accent}>/</span>
          <span>{state.filter}</span>
          {state.filtering ? <span bg={palette.selectionBg}> </span> : null}
        </text>
      ) : null}
      <text fg={palette.dim} height={1} wrapMode="none">
        {state.showHelp ? HELP_FULL : state.detail ? HELP_DETAIL : HELP_SHORT}
      </text>
    </box>
  )
}
