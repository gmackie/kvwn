/**
 * What Enter opens: one row, in depth. Fetched by the host on demand, never as part of a refresh —
 * a detail costs one or two requests, and the list must not pay that for every row.
 *
 * Each part degrades on its own, for the same reason panes do: a worker's settings answer on a
 * wrangler login while its error groups need Workers Observability.
 */
import {
  type CloudflareApiError,
  D1,
  type D1Stat,
  type D1Summary,
  type ErrorGroup,
  type FleetStat,
  type QueueBacklog,
  type QueueStat,
  type QueueSummary,
  Queues,
  Telemetry,
  type WorkerSettings,
  Workers,
} from "@kvwn/core"
import { Effect } from "effect"
import type { Pane } from "./keys.ts"
import { type PaneFailure, type Snapshot, toFailure } from "./snapshot.ts"

export type DetailData =
  | {
      readonly kind: "worker"
      readonly name: string
      readonly stat: FleetStat | undefined
      readonly settings: WorkerSettings | undefined
      readonly settingsFailure: PaneFailure | undefined
      readonly errors: ReadonlyArray<ErrorGroup> | undefined
      readonly errorsFailure: PaneFailure | undefined
    }
  | {
      readonly kind: "queue"
      readonly queue: QueueSummary
      readonly stat: QueueStat | undefined
      /** Exact and point-in-time, unlike the sampled figure in the list. */
      readonly backlog: QueueBacklog | undefined
      readonly backlogFailure: PaneFailure | undefined
    }
  | {
      readonly kind: "d1"
      readonly database: D1Summary
      readonly stat: D1Stat | undefined
    }

export type DetailResult =
  | { readonly status: "loading" }
  | { readonly status: "ok"; readonly data: DetailData }
  | { readonly status: "failed"; readonly failure: PaneFailure }

export const detailKey = (pane: Pane, key: string) => `${pane}:${key}`

const optional = <A>(effect: Effect.Effect<A, CloudflareApiError>) =>
  effect.pipe(
    Effect.map((value) => ({ value: value as A | undefined, failure: undefined })),
    Effect.catchTag("CloudflareApiError", (e) =>
      Effect.succeed({ value: undefined, failure: toFailure(e) as PaneFailure | undefined }),
    ),
  )

const notFound = (what: string): DetailResult => ({
  status: "failed",
  failure: {
    message: `${what} is no longer in the snapshot`,
    fix: "refresh with r",
    authRequired: false,
  },
})

/** Fetch the detail for one row. Names in `snapshot` are authoritative; only the depth is fetched. */
export const detail = (
  pane: Pane,
  key: string,
  snapshot: Snapshot,
): Effect.Effect<DetailResult, never, Workers | Telemetry | Queues | D1> =>
  Effect.gen(function* () {
    if (pane === "workers") {
      if (!snapshot.workers.ok) return notFound(`worker ${key}`)
      const workers = yield* Workers
      const telemetry = yield* Telemetry
      const [settings, errors] = yield* Effect.all(
        [
          optional(workers.settings(key)),
          optional(
            telemetry.errorGroups({
              worker: key,
              from: snapshot.window.from,
              to: snapshot.window.to,
              top: 5,
            }),
          ),
        ],
        { concurrency: 2 },
      )
      return {
        status: "ok",
        data: {
          kind: "worker",
          name: key,
          stat: snapshot.workers.data.stats?.get(key),
          settings: settings.value,
          settingsFailure: settings.failure,
          errors: errors.value,
          errorsFailure: errors.failure,
        },
      }
    }
    if (pane === "queues") {
      const queue = snapshot.queues.ok
        ? snapshot.queues.data.queues.find((q) => q.id === key)
        : undefined
      if (!queue || !snapshot.queues.ok) return notFound(`queue ${key}`)
      const backlog = yield* optional((yield* Queues).metrics(key))
      return {
        status: "ok",
        data: {
          kind: "queue",
          queue,
          stat: snapshot.queues.data.stats?.get(key),
          backlog: backlog.value,
          backlogFailure: backlog.failure,
        },
      }
    }
    const database = snapshot.d1.ok
      ? snapshot.d1.data.databases.find((d) => d.id === key)
      : undefined
    if (!database || !snapshot.d1.ok) return notFound(`database ${key}`)
    // D1 has no per-database call worth making: the grouped stats already hold everything.
    yield* D1
    return { status: "ok", data: { kind: "d1", database, stat: snapshot.d1.data.stats?.get(key) } }
  })
