/**
 * The stateful shell: owns cursor, filter and focus, and turns key presses into state.
 *
 * `App` is deliberately stateless so it can be rendered under the test renderer with any state.
 * This wraps it with the parts that need a terminal. Snapshots arrive as props — React keeps the
 * state across a re-render of the same component type, so the refresh loop can push new data
 * without disturbing where the user is looking.
 */
import { useKeyboard, useTerminalDimensions } from "@opentui/react"
import type { ReactNode } from "react"
import { useCallback, useRef, useState } from "react"
import { App, type AppState, initialState, type TailView, viewsFor } from "./app.tsx"
import { type DetailResult, detailKey } from "./detail.ts"
import { actionFor, type KeyLike, type Pane } from "./keys.ts"
import type { Row } from "./rows/row.ts"
import type { Snapshot } from "./snapshot.ts"
import { reduce } from "./state.ts"

export interface MonitorProps {
  readonly snapshot: Snapshot
  readonly account: string
  readonly refreshMs: number
  readonly now: number
  readonly refreshing?: boolean | undefined
  readonly initialPane?: Pane | undefined
  /** Ask the host to fetch immediately rather than waiting for the next tick. */
  readonly onRefresh?: (() => void) | undefined
  /** The user opened a row; the host fetches its detail. */
  readonly onSelect?: ((pane: Pane, row: Row) => void) | undefined
  /** The user asked to leave; the host tears the screen down. */
  readonly onQuit?: (() => void) | undefined
  /** Details the host has fetched so far, by `detailKey`. */
  readonly details?: ReadonlyMap<string, DetailResult> | undefined
  /** Start or stop the live tail of a worker. Called only when the request actually changes. */
  readonly onTail?: ((on: boolean, worker: string | undefined) => void) | undefined
  /** The running tail, as the host has it. */
  readonly tail?: TailView | undefined
}

/** Rows of table each pane gets, mirroring the App's own budget. */
const pageSizeFor = (rows: number) => Math.max(3, Math.floor((rows - 6) / 3))

export const Monitor = ({
  snapshot,
  account,
  refreshMs,
  now,
  refreshing,
  initialPane,
  onRefresh,
  onSelect,
  onQuit,
  details,
  onTail,
  tail,
}: MonitorProps): ReactNode => {
  const { height: rows } = useTerminalDimensions()
  const [state, setState] = useState<AppState>(
    initialPane ? { ...initialState, pane: initialPane } : initialState,
  )

  // The handler reads state through a ref rather than its closure, so a second key arriving
  // before React has re-rendered is reduced against the state the first one produced.
  const latest = useRef({ state, snapshot })
  latest.current = { state, snapshot }

  const handle = useCallback(
    (key: KeyLike & { preventDefault?: () => void }) => {
      const current = latest.current.state
      const focused = viewsFor(latest.current.snapshot, current.filter)[current.pane].rows
      const action = actionFor(key, { filtering: current.filtering, pageSize: pageSizeFor(rows) })
      if (!action) return
      key.preventDefault?.()
      const selected = focused[current.cursor]
      const { state: next, effect } = reduce(current, action, {
        length: focused.length,
        pageSize: pageSizeFor(rows),
        selected,
      })
      latest.current = { ...latest.current, state: next }
      setState(next)
      if (effect === "quit") onQuit?.()
      if (effect === "refresh") onRefresh?.()
      if (effect === "select" && selected) onSelect?.(current.pane, selected)
      // Tailing is state, not an effect: the host is told when it changes, including when
      // closing the detail turns it off.
      if (next.tailing !== current.tailing) {
        onTail?.(next.tailing === true, (current.detail ?? next.detail)?.key)
      }
    },
    [rows, onQuit, onRefresh, onSelect, onTail],
  )

  useKeyboard(handle)

  const dispatch = useCallback(
    (action: Parameters<typeof reduce>[1]) => {
      const current = latest.current.state
      const { state: next } = reduce(current, action, { length: 0, pageSize: pageSizeFor(rows) })
      latest.current = { ...latest.current, state: next }
      setState(next)
    },
    [rows],
  )

  return (
    <App
      snapshot={snapshot}
      state={state}
      now={now}
      account={account}
      refreshMs={refreshMs}
      rows={rows}
      refreshing={refreshing ?? false}
      detail={
        state.detail ? details?.get(detailKey(state.detail.pane, state.detail.key)) : undefined
      }
      {...(tail ? { tail } : {})}
      onFocusPane={(pane) => dispatch({ kind: "pane", pane })}
      onRowClick={(pane, index) => dispatch({ kind: "focusRow", pane, index })}
    />
  )
}
