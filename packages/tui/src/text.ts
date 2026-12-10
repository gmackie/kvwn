/**
 * The monitor as plain text: what `kvwn --once` prints and what `--json` sits beside.
 *
 * Deliberately free of OpenTUI. The screen needs Bun (OpenTUI's native library has no Node
 * build yet); a single frame in a pipe should not, so this renders the same rows the screen shows
 * with nothing but string arithmetic. It is also what the frame tests can run anywhere.
 */

import { duration } from "./format.ts"
import type { Pane } from "./keys.ts"
import { columnWidths, headerLine, rowLine } from "./rows/layout.ts"
import type { Snapshot } from "./snapshot.ts"
import { severityMark } from "./theme.ts"
import { type AppState, initialState, viewsFor } from "./views.ts"

export interface RenderTextOptions {
  readonly snapshot: Snapshot
  readonly account: string
  readonly refreshMs: number
  readonly pane?: Pane | undefined
  readonly now?: number | undefined
  /** Rows of table per pane; the rest is summarised as "… N more". */
  readonly limit?: number | undefined
  readonly state?: AppState | undefined
}

export const renderText = ({
  snapshot,
  account,
  refreshMs,
  pane,
  now = Date.now(),
  limit = 20,
  state = initialState,
}: RenderTextOptions): string => {
  const views = viewsFor(snapshot, state.filter)
  const age = duration(Math.max(0, now - snapshot.at))
  const out: Array<string> = [
    `kvwn monitor  account ${account}  window ${duration(snapshot.window.to - snapshot.window.from)}` +
      `  updated ${age} ago  every ${duration(refreshMs)}`,
  ]
  const panes: ReadonlyArray<Pane> = pane ? [pane] : ["workers", "queues", "d1"]
  for (const id of panes) {
    const v = views[id]
    out.push("")
    out.push(v.count !== undefined ? `${v.title} ${v.count}` : v.title)
    if (v.failure) {
      out.push(`  unavailable: ${v.failure.message}`)
      out.push(`  fix: ${v.failure.fix}`)
      continue
    }
    if (v.degraded) out.push(`  statistics unavailable: ${v.degraded.fix}`)
    const visible = v.rows.slice(0, limit)
    const widths = columnWidths(v.columns, visible)
    out.push(headerLine(v.columns, widths))
    for (const r of visible) out.push(rowLine(r, widths, severityMark(r.severity)))
    if (v.rows.length > visible.length) out.push(`  … ${v.rows.length - visible.length} more`)
  }
  return out.join("\n")
}
