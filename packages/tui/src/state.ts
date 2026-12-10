/**
 * The reducer behind the monitor screen.
 *
 * Pure, and separate from the component, so every key press can be tested without a terminal.
 * Actions that reach outside the screen — quitting, forcing a refresh, opening a row — are
 * returned as an effect for the caller to perform rather than performed here.
 */

import { type Action, cyclePane, moveCursor } from "./keys.ts"
import type { Row } from "./rows/row.ts"
import type { AppState } from "./views.ts"

export interface ReduceContext {
  /** Rows in the focused pane, so the cursor can be clamped to it. */
  readonly length: number
  readonly pageSize: number
  /** The row under the cursor, so `select` knows what to open. */
  readonly selected?: Row | undefined
}

export type SideEffect = "quit" | "refresh" | "select" | undefined

export interface Reduction {
  readonly state: AppState
  readonly effect: SideEffect
}

const keep = (state: AppState): Reduction => ({ state, effect: undefined })

const MODAL_BLOCKS = new Set<Action["kind"]>([
  "pane",
  "cyclePane",
  "move",
  "jump",
  "startFilter",
  "filterInput",
  "filterBackspace",
  "endFilter",
  "focusRow",
])

export const reduce = (state: AppState, action: Action, ctx: ReduceContext): Reduction => {
  if (state.detail && MODAL_BLOCKS.has(action.kind)) return keep(state)
  switch (action.kind) {
    case "quit":
      return { state, effect: "quit" }
    case "refresh":
      return { state, effect: "refresh" }
    case "select": {
      if (state.filtering || state.detail || !ctx.selected) return keep(state)
      const { key, name } = ctx.selected
      return { state: { ...state, detail: { pane: state.pane, key, name } }, effect: "select" }
    }

    case "pane":
      // Changing pane resets the cursor: row 4 of one pane has nothing to do with row 4 of another.
      // Focusing the pane you are already in changes nothing — which also keeps a row click
      // intact, since the click bubbles from the row to the pane's frame after it.
      if (action.pane === state.pane) return keep(state)
      return keep({ ...state, pane: action.pane, cursor: 0 })
    case "cyclePane":
      return keep({ ...state, pane: cyclePane(state.pane, action.direction), cursor: 0 })

    case "move":
      return keep({ ...state, cursor: moveCursor(state.cursor, action.delta, ctx.length) })
    case "jump":
      return keep({
        ...state,
        cursor: action.to === "top" ? 0 : Math.max(0, ctx.length - 1),
      })

    case "startFilter":
      return keep({ ...state, filtering: true })
    case "filterInput":
      // Filtering changes which rows exist, so the cursor goes back to the top.
      return keep({ ...state, filter: state.filter + action.text, cursor: 0 })
    case "filterBackspace":
      return keep({ ...state, filter: state.filter.slice(0, -1), cursor: 0 })
    case "endFilter":
      return keep(
        action.keep
          ? { ...state, filtering: false }
          : { ...state, filtering: false, filter: "", cursor: 0 },
      )

    case "focusRow":
      // A click lands on a specific row of a specific pane, so both move at once; the reducer
      // trusts the index it was given and clamps it against that pane's length on the next move.
      return keep({ ...state, pane: action.pane, cursor: Math.max(0, action.index) })
    case "tail":
      // Only a worker has a live tail, and only while its detail is open.
      if (state.detail?.pane !== "workers") return keep(state)
      return keep({ ...state, tailing: !state.tailing })
    case "help":
      return keep({ ...state, showHelp: !state.showHelp })
    case "back":
      // Escape backs out of the nearest thing: help, then the detail, then the filter.
      if (state.showHelp) return keep({ ...state, showHelp: false })
      if (state.detail) return keep({ ...state, detail: undefined, tailing: false })
      if (state.filter) return keep({ ...state, filter: "", cursor: 0 })
      return keep(state)

    default:
      return keep(state)
  }
}
