/**
 * One refresh: everything the three panes need, fetched together.
 *
 * Each pane is caught independently. The credential story differs per pane — Workers telemetry
 * needs a token with Workers Observability, while the queue and D1 datasets answer on a plain
 * wrangler login — so one pane failing must never blank the other two. A failed pane carries its
 * message and the fix that applies to it, and renders as "unavailable", which is distinct from
 * "zero".
 */
import {
  authFixHint,
  type CloudflareApiError,
  D1,
  type D1Stat,
  type D1Summary,
  type FleetStat,
  type QueueBacklog,
  type QueueStat,
  type QueueSummary,
  Queues,
  Telemetry,
  type WorkerSummary,
  Workers,
} from "@kvwn/core"
import { Effect } from "effect"

export interface PaneFailure {
  readonly message: string
  readonly fix: string
  /** True when the pane would work with a better-scoped credential. */
  readonly authRequired: boolean
}

/**
 * The outcome of fetching one pane. Named for the result rather than the pane, because `Pane` in
 * `keys.ts` already means *which* pane has focus.
 */
export type PaneResult<A> =
  | { readonly ok: true; readonly data: A }
  | { readonly ok: false; readonly failure: PaneFailure }

export interface WorkersData {
  readonly workers: ReadonlyArray<WorkerSummary>
  /** Undefined when the list loaded but telemetry did not — the names still show, the rates do not. */
  readonly stats: ReadonlyMap<string, FleetStat> | undefined
  readonly statsFailure: PaneFailure | undefined
}

export interface QueuesData {
  readonly queues: ReadonlyArray<QueueSummary>
  readonly stats: ReadonlyMap<string, QueueStat> | undefined
  readonly statsFailure: PaneFailure | undefined
  /** Exact point-in-time backlog per queue id; a queue whose fetch failed is simply absent. */
  readonly backlogs?: ReadonlyMap<string, QueueBacklog> | undefined
}

/**
 * Exact backlogs are one request per queue, so they are fetched for at most this many. Past that,
 * the pane falls back to the sampled figure for the rest rather than turning every refresh into a
 * burst of hundreds of calls.
 */
export const MAX_EXACT_BACKLOGS = 50

export interface D1Data {
  readonly databases: ReadonlyArray<D1Summary>
  readonly stats: ReadonlyMap<string, D1Stat> | undefined
  readonly statsFailure: PaneFailure | undefined
}

export interface Snapshot {
  /** Epoch ms the refresh completed, so the header can show its age. */
  readonly at: number
  readonly window: { readonly from: number; readonly to: number }
  readonly workers: PaneResult<WorkersData>
  readonly queues: PaneResult<QueuesData>
  readonly d1: PaneResult<D1Data>
}

export const toFailure = (e: CloudflareApiError): PaneFailure => ({
  message: e.message,
  fix: authFixHint(e),
  authRequired: e.isAuthError,
})

const failed = <A>(e: CloudflareApiError): PaneResult<A> => ({ ok: false, failure: toFailure(e) })

/** Statistics are optional detail: losing them degrades a pane, it does not empty it. */
const optionalStats = <A>(effect: Effect.Effect<A, CloudflareApiError>) =>
  effect.pipe(
    Effect.map((stats) => ({ stats: stats as A | undefined, statsFailure: undefined })),
    Effect.catchTag("CloudflareApiError", (e) =>
      Effect.succeed({ stats: undefined, statsFailure: toFailure(e) }),
    ),
  )

/**
 * Every queue with its sampled stats and exact backlog. Fails only when the queue list itself
 * cannot be read; missing stats or backlogs degrade instead. Shared by the monitor and the web UI.
 */
export const queuesData = (
  window: SnapshotWindow,
): Effect.Effect<QueuesData, CloudflareApiError, Queues> =>
  Effect.gen(function* () {
    const queuesService = yield* Queues
    const queues = yield* queuesService.list
    // The sampled analytics have no rows for a queue with no traffic in the window, so on their
    // own most quiet queues read as "unknown" — including a dead-letter queue quietly filling up.
    // The exact figure is one request per queue and answers on the wrangler login. It needs only
    // the list, so it runs alongside the sampled stats rather than after them.
    const exactBacklogs = Effect.all(
      queues.slice(0, MAX_EXACT_BACKLOGS).map((q) =>
        queuesService.metrics(q.id).pipe(
          Effect.map((m) => [q.id, m] as const),
          Effect.catchTag("CloudflareApiError", () => Effect.succeed(undefined)),
        ),
      ),
      { concurrency: 16 },
    )
    const [stats, exact] = yield* Effect.all(
      [optionalStats(queuesService.stats(window)), exactBacklogs],
      { concurrency: 2 },
    )
    const backlogs = new Map<string, QueueBacklog>()
    for (const entry of exact) if (entry) backlogs.set(entry[0], entry[1])
    return { queues, ...stats, backlogs }
  })

/** Every D1 database with its stats. Fails only when the list cannot be read. */
export const d1Data = (window: SnapshotWindow): Effect.Effect<D1Data, CloudflareApiError, D1> =>
  Effect.gen(function* () {
    const d1Service = yield* D1
    const [databases, stats] = yield* Effect.all(
      [d1Service.list, optionalStats(d1Service.stats(window))],
      { concurrency: 2 },
    )
    return { databases, ...stats }
  })

export interface SnapshotWindow {
  readonly from: number
  readonly to: number
}

export const snapshot = (
  window: SnapshotWindow,
): Effect.Effect<Snapshot, never, Workers | Telemetry | Queues | D1> =>
  Effect.gen(function* () {
    const workersService = yield* Workers
    const telemetry = yield* Telemetry
    const queuesService = yield* Queues
    const d1Service = yield* D1

    const workersPane = Effect.gen(function* () {
      const [workers, stats] = yield* Effect.all(
        [workersService.list, optionalStats(telemetry.fleetStats(window))],
        { concurrency: 2 },
      )
      return { ok: true as const, data: { workers, ...stats } }
    }).pipe(Effect.catchTag("CloudflareApiError", (e) => Effect.succeed(failed<WorkersData>(e))))

    const queuesPane = queuesData(window).pipe(
      Effect.provideService(Queues, queuesService),
      Effect.map((data) => ({ ok: true as const, data })),
      Effect.catchTag("CloudflareApiError", (e) => Effect.succeed(failed<QueuesData>(e))),
    )

    const d1Pane = d1Data(window).pipe(
      Effect.provideService(D1, d1Service),
      Effect.map((data) => ({ ok: true as const, data })),
      Effect.catchTag("CloudflareApiError", (e) => Effect.succeed(failed<D1Data>(e))),
    )

    // Three panes at once: a refresh costs one round trip, not three.
    const [workers, queues, d1] = yield* Effect.all([workersPane, queuesPane, d1Pane], {
      concurrency: 3,
    })

    return { at: Date.now(), window, workers, queues, d1 }
  })

/** The window a refresh covers, ending now. */
export const windowEndingNow = (spanMs: number, now = Date.now()): SnapshotWindow => ({
  from: now - spanMs,
  to: now,
})
