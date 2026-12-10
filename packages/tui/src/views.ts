/**
 * The screen's state and the rows each pane shows, as plain data.
 *
 * Kept apart from the components on purpose: `text.ts` renders these with no terminal library, so
 * `--once` and `--json` run under Node, where OpenTUI's native renderer cannot load.
 */
import type { Pane as PaneId } from "./keys.ts"
import { D1_COLUMNS, d1Rows } from "./rows/d1.ts"
import { QUEUE_COLUMNS, queueRows } from "./rows/queues.ts"
import { bySeverity, filterByName, type Row } from "./rows/row.ts"
import { WORKER_COLUMNS, workerRows } from "./rows/workers.ts"
import type { PaneFailure, Snapshot } from "./snapshot.ts"

/** The row a detail panel is open for. */
export interface DetailSelection {
  readonly pane: PaneId
  readonly key: string
  readonly name: string
}

export interface AppState {
  readonly pane: PaneId
  readonly cursor: number
  readonly filter: string
  readonly filtering: boolean
  readonly showHelp: boolean
  /** An open detail panel; the panes are hidden while it is. */
  readonly detail?: DetailSelection | undefined
  /** Whether the open worker detail is streaming its live tail. */
  readonly tailing?: boolean | undefined
}

/** The live tail as the host has it so far; the screen only renders it. */
export interface TailView {
  readonly worker: string
  readonly status: "starting" | "live" | "stopped" | "failed"
  readonly lines: ReadonlyArray<string>
  /**
   * Lines evicted from the front of `lines` so far. Line `i` of `lines` is line `dropped + i` of
   * the stream, which gives every line a key that stays put as the buffer scrolls.
   */
  readonly dropped?: number | undefined
  readonly error?: string | undefined
}

export const initialState: AppState = {
  pane: "workers",
  cursor: 0,
  filter: "",
  filtering: false,
  showHelp: false,
}

export interface PaneContent {
  readonly title: string
  readonly columns: ReadonlyArray<string>
  readonly rows: ReadonlyArray<Row>
  readonly count: number | undefined
  readonly failure: PaneFailure | undefined
  readonly degraded: PaneFailure | undefined
}

/** Build all three panes' rows from a snapshot, sorted worst-first and filtered. */
export const viewsFor = (snapshot: Snapshot, filter: string): Record<PaneId, PaneContent> => {
  const workers = snapshot.workers.ok
    ? {
        title: "WORKERS",
        columns: WORKER_COLUMNS as ReadonlyArray<string>,
        rows: filterByName(
          bySeverity(workerRows(snapshot.workers.data.workers, snapshot.workers.data.stats)),
          filter,
        ),
        count: snapshot.workers.data.workers.length,
        failure: undefined,
        degraded: snapshot.workers.data.statsFailure,
      }
    : {
        title: "WORKERS",
        columns: WORKER_COLUMNS as ReadonlyArray<string>,
        rows: [],
        count: undefined,
        failure: snapshot.workers.failure,
        degraded: undefined,
      }

  const queues = snapshot.queues.ok
    ? {
        title: "QUEUES",
        columns: QUEUE_COLUMNS as ReadonlyArray<string>,
        rows: filterByName(
          bySeverity(
            queueRows(
              snapshot.queues.data.queues,
              snapshot.queues.data.stats,
              snapshot.queues.data.backlogs,
              // The snapshot's own time, not the wall clock: "oldest waiting" is measured when the
              // backlog was read, and rendering stays deterministic.
              snapshot.at,
            ),
          ),
          filter,
        ),
        count: snapshot.queues.data.queues.length,
        failure: undefined,
        degraded: snapshot.queues.data.statsFailure,
      }
    : {
        title: "QUEUES",
        columns: QUEUE_COLUMNS as ReadonlyArray<string>,
        rows: [],
        count: undefined,
        failure: snapshot.queues.failure,
        degraded: undefined,
      }

  const d1 = snapshot.d1.ok
    ? {
        title: "D1",
        columns: D1_COLUMNS as ReadonlyArray<string>,
        rows: filterByName(
          bySeverity(d1Rows(snapshot.d1.data.databases, snapshot.d1.data.stats)),
          filter,
        ),
        count: snapshot.d1.data.databases.length,
        failure: undefined,
        degraded: snapshot.d1.data.statsFailure,
      }
    : {
        title: "D1",
        columns: D1_COLUMNS as ReadonlyArray<string>,
        rows: [],
        count: undefined,
        failure: snapshot.d1.failure,
        degraded: undefined,
      }

  return { workers, queues, d1 }
}
