/**
 * Cloudflare Queues: configuration and REST backlog from the account API, rates and lag from
 * GraphQL analytics.
 *
 * Backlog is read two ways on purpose. `metrics` is exact and point-in-time, so it is what a
 * detail view shows; `backlog` is sampled but covers every queue in one request, so it is what a
 * list shows. Fanning `metrics` out across a whole account would be one request per queue.
 */
import { Context, Effect, Layer, Schema } from "effect"
import type { CloudflareApiError } from "../errors.ts"
import { Analytics } from "./analytics.ts"
import { CloudflareApi } from "./api.ts"

// ── Wire schemas ────────────────────────────────────────────────────

const ConsumerSettingsWire = Schema.Struct({
  batch_size: Schema.optional(Schema.NullOr(Schema.Number)),
  max_retries: Schema.optional(Schema.NullOr(Schema.Number)),
  max_wait_time_ms: Schema.optional(Schema.NullOr(Schema.Number)),
  max_concurrency: Schema.optional(Schema.NullOr(Schema.Number)),
  retry_delay: Schema.optional(Schema.NullOr(Schema.Number)),
})

const ConsumerWire = Schema.Struct({
  consumer_id: Schema.optional(Schema.String),
  script: Schema.optional(Schema.NullOr(Schema.String)),
  type: Schema.optional(Schema.String),
  settings: Schema.optional(Schema.NullOr(ConsumerSettingsWire)),
})

const ProducerWire = Schema.Struct({
  script: Schema.optional(Schema.NullOr(Schema.String)),
  type: Schema.optional(Schema.String),
})

const QueueWire = Schema.Struct({
  queue_id: Schema.String,
  queue_name: Schema.String,
  created_on: Schema.optional(Schema.String),
  modified_on: Schema.optional(Schema.String),
  producers_total_count: Schema.optional(Schema.Number),
  consumers_total_count: Schema.optional(Schema.Number),
  producers: Schema.optional(Schema.NullOr(Schema.Array(ProducerWire))),
  consumers: Schema.optional(Schema.NullOr(Schema.Array(ConsumerWire))),
  settings: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        delivery_delay: Schema.optional(Schema.NullOr(Schema.Number)),
        message_retention_period: Schema.optional(Schema.NullOr(Schema.Number)),
      }),
    ),
  ),
})

const MetricsWire = Schema.Struct({
  backlog_count: Schema.optional(Schema.NullOr(Schema.Number)),
  backlog_bytes: Schema.optional(Schema.NullOr(Schema.Number)),
  oldest_message_timestamp_ms: Schema.optional(Schema.NullOr(Schema.Number)),
})

const OpsGroupWire = Schema.Struct({
  count: Schema.Number,
  avg: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        lagTime: Schema.optional(Schema.NullOr(Schema.Number)),
        retryCount: Schema.optional(Schema.NullOr(Schema.Number)),
      }),
    ),
  ),
  sum: Schema.optional(
    Schema.NullOr(Schema.Struct({ bytes: Schema.optional(Schema.NullOr(Schema.Number)) })),
  ),
  dimensions: Schema.Struct({
    queueId: Schema.String,
    actionType: Schema.optional(Schema.String),
    outcome: Schema.optional(Schema.NullOr(Schema.String)),
  }),
})

const OpsWire = Schema.Struct({
  queueMessageOperationsAdaptiveGroups: Schema.optional(Schema.NullOr(Schema.Array(OpsGroupWire))),
})

const BacklogGroupWire = Schema.Struct({
  avg: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        messages: Schema.optional(Schema.NullOr(Schema.Number)),
        bytes: Schema.optional(Schema.NullOr(Schema.Number)),
      }),
    ),
  ),
  dimensions: Schema.Struct({ queueId: Schema.String }),
})

const BacklogWire = Schema.Struct({
  // Singular, despite the docs also naming a plural form: the plural errors, this one does not.
  queueBacklogAdaptiveGroups: Schema.optional(Schema.NullOr(Schema.Array(BacklogGroupWire))),
})

// ── Domain model ────────────────────────────────────────────────────

export interface QueueConsumer {
  readonly consumerId: string | undefined
  readonly script: string | undefined
  readonly type: string | undefined
  readonly batchSize: number | undefined
  readonly maxRetries: number | undefined
  readonly maxConcurrency: number | undefined
  readonly maxWaitTimeMs: number | undefined
  readonly retryDelay: number | undefined
}

export interface QueueSummary {
  readonly id: string
  readonly name: string
  readonly createdOn: string | undefined
  readonly modifiedOn: string | undefined
  readonly producerCount: number
  readonly producers: ReadonlyArray<string>
  readonly consumers: ReadonlyArray<QueueConsumer>
  readonly deliveryDelay: number | undefined
  readonly retentionPeriod: number | undefined
}

/** Exact, point-in-time backlog for one queue. */
export interface QueueBacklog {
  readonly count: number
  readonly bytes: number
  /** Epoch ms of the oldest queued message; `undefined` when the queue is empty. */
  readonly oldestMessageMs: number | undefined
}

/** Sampled rates over a window, one row per queue. */
export interface QueueStat {
  readonly queueId: string
  readonly writes: number
  readonly reads: number
  readonly deletes: number
  readonly bytes: number
  /** Mean ms between a message being written and consumed. */
  readonly lagMs: number | undefined
  readonly retries: number | undefined
  /** Deletes whose outcome was the dead-letter queue. */
  readonly dlq: number
  /** Mean backlog over the window, when the backlog dataset returned rows. */
  readonly backlogMessages: number | undefined
  readonly backlogBytes: number | undefined
}

export interface QueuesShape {
  readonly list: Effect.Effect<ReadonlyArray<QueueSummary>, CloudflareApiError>
  readonly metrics: (id: string) => Effect.Effect<QueueBacklog, CloudflareApiError>
  readonly stats: (params: {
    readonly from: number
    readonly to: number
  }) => Effect.Effect<ReadonlyMap<string, QueueStat>, CloudflareApiError>
}

export class Queues extends Context.Service<Queues, QueuesShape>()("kvwn/Queues") {}

const OPS_QUERY = `query QueueOps($accountTag: string!, $start: Time!, $end: Time!) {
  viewer { accounts(filter: { accountTag: $accountTag }) {
    queueMessageOperationsAdaptiveGroups(
      limit: 1000
      filter: { datetime_geq: $start, datetime_leq: $end }
    ) {
      count
      avg { lagTime retryCount }
      sum { bytes }
      dimensions { queueId actionType outcome }
    }
  } }
}`

const BACKLOG_QUERY = `query QueueBacklog($accountTag: string!, $start: Time!, $end: Time!) {
  viewer { accounts(filter: { accountTag: $accountTag }) {
    queueBacklogAdaptiveGroups(
      limit: 1000
      filter: { datetime_geq: $start, datetime_leq: $end }
    ) {
      avg { messages bytes }
      dimensions { queueId }
    }
  } }
}`

const nn = <T>(v: T | null | undefined): T | undefined => (v === null ? undefined : v)
const iso = (ms: number) => new Date(ms).toISOString()

const emptyStat = (queueId: string): QueueStat => ({
  queueId,
  writes: 0,
  reads: 0,
  deletes: 0,
  bytes: 0,
  lagMs: undefined,
  retries: undefined,
  dlq: 0,
  backlogMessages: undefined,
  backlogBytes: undefined,
})

export const layerQueues = Layer.effect(
  Queues,
  Effect.gen(function* () {
    const api = yield* CloudflareApi
    const analytics = yield* Analytics

    const list = api.get("/queues", Schema.Array(QueueWire)).pipe(
      Effect.map((queues) =>
        queues.map(
          (q): QueueSummary => ({
            id: q.queue_id,
            name: q.queue_name,
            createdOn: q.created_on,
            modifiedOn: q.modified_on,
            producerCount: q.producers_total_count ?? (q.producers ?? []).length,
            producers: (q.producers ?? []).flatMap((p) => (p.script ? [p.script] : [])),
            consumers: (q.consumers ?? []).map(
              (c): QueueConsumer => ({
                consumerId: c.consumer_id,
                script: nn(c.script),
                type: c.type,
                batchSize: nn(c.settings?.batch_size),
                maxRetries: nn(c.settings?.max_retries),
                maxConcurrency: nn(c.settings?.max_concurrency),
                maxWaitTimeMs: nn(c.settings?.max_wait_time_ms),
                retryDelay: nn(c.settings?.retry_delay),
              }),
            ),
            deliveryDelay: nn(q.settings?.delivery_delay),
            retentionPeriod: nn(q.settings?.message_retention_period),
          }),
        ),
      ),
    )

    const metrics = (id: string) =>
      api.get(`/queues/${encodeURIComponent(id)}/metrics`, MetricsWire).pipe(
        Effect.map((m): QueueBacklog => {
          const oldest = nn(m.oldest_message_timestamp_ms)
          return {
            count: nn(m.backlog_count) ?? 0,
            bytes: nn(m.backlog_bytes) ?? 0,
            // Cloudflare reports 0 for "nothing queued", which is not a timestamp.
            oldestMessageMs: oldest && oldest > 0 ? oldest : undefined,
          }
        }),
      )

    const stats = (params: { from: number; to: number }) =>
      Effect.gen(function* () {
        const variables = { start: iso(params.from), end: iso(params.to) }
        const ops = yield* analytics.account({ query: OPS_QUERY, variables }, OpsWire)
        const backlog = yield* analytics.account({ query: BACKLOG_QUERY, variables }, BacklogWire)

        const out = new Map<string, QueueStat>()
        const at = (id: string) => {
          const existing = out.get(id)
          if (existing) return existing
          const fresh = emptyStat(id)
          out.set(id, fresh)
          return fresh
        }

        // Lag is only meaningful on the consume side, so it is averaged across read rows alone.
        const lagTotal = new Map<string, { sum: number; count: number }>()
        for (const g of ops.queueMessageOperationsAdaptiveGroups ?? []) {
          const id = g.dimensions.queueId
          const prev = at(id)
          const action = g.dimensions.actionType ?? ""
          const bytes = nn(g.sum?.bytes) ?? 0
          const next: QueueStat = {
            ...prev,
            bytes: prev.bytes + bytes,
            writes: prev.writes + (action === "WriteMessage" ? g.count : 0),
            reads: prev.reads + (action === "ReadMessage" ? g.count : 0),
            deletes: prev.deletes + (action === "DeleteMessage" ? g.count : 0),
            dlq: prev.dlq + (nn(g.dimensions.outcome) === "dlq" ? g.count : 0),
            retries: Math.max(prev.retries ?? 0, nn(g.avg?.retryCount) ?? 0),
          }
          out.set(id, next)
          const lag = nn(g.avg?.lagTime)
          if (action === "ReadMessage" && lag !== undefined && g.count > 0) {
            const acc = lagTotal.get(id) ?? { sum: 0, count: 0 }
            lagTotal.set(id, { sum: acc.sum + lag * g.count, count: acc.count + g.count })
          }
        }
        for (const [id, acc] of lagTotal) {
          const prev = out.get(id)
          if (prev && acc.count > 0) out.set(id, { ...prev, lagMs: acc.sum / acc.count })
        }
        for (const g of backlog.queueBacklogAdaptiveGroups ?? []) {
          const id = g.dimensions.queueId
          const prev = at(id)
          out.set(id, {
            ...prev,
            backlogMessages: nn(g.avg?.messages),
            backlogBytes: nn(g.avg?.bytes),
          })
        }
        return out as ReadonlyMap<string, QueueStat>
      })

    return { list, metrics, stats }
  }),
)
