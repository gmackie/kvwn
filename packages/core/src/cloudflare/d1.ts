/**
 * Cloudflare D1: the database list from the account API, query volume and latency from GraphQL
 * analytics.
 *
 * Every analytics call is grouped by `databaseId` and issued once for the whole account. An
 * account can hold dozens of databases, so per-database queries are not an option.
 */
import { Context, Effect, Layer, Schema } from "effect"
import type { CloudflareApiError } from "../errors.ts"
import { Analytics } from "./analytics.ts"
import { CloudflareApi } from "./api.ts"

const DatabaseWire = Schema.Struct({
  uuid: Schema.String,
  name: Schema.String,
  version: Schema.optional(Schema.NullOr(Schema.String)),
  created_at: Schema.optional(Schema.NullOr(Schema.String)),
  num_tables: Schema.optional(Schema.NullOr(Schema.Number)),
  file_size: Schema.optional(Schema.NullOr(Schema.Number)),
})

const AnalyticsGroupWire = Schema.Struct({
  sum: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        readQueries: Schema.optional(Schema.NullOr(Schema.Number)),
        writeQueries: Schema.optional(Schema.NullOr(Schema.Number)),
        rowsRead: Schema.optional(Schema.NullOr(Schema.Number)),
        rowsWritten: Schema.optional(Schema.NullOr(Schema.Number)),
      }),
    ),
  ),
  quantiles: Schema.optional(
    Schema.NullOr(
      Schema.Struct({ queryBatchTimeMsP90: Schema.optional(Schema.NullOr(Schema.Number)) }),
    ),
  ),
  dimensions: Schema.Struct({ databaseId: Schema.String }),
})

const AnalyticsWire = Schema.Struct({
  d1AnalyticsAdaptiveGroups: Schema.optional(Schema.NullOr(Schema.Array(AnalyticsGroupWire))),
})

const StorageGroupWire = Schema.Struct({
  max: Schema.optional(
    Schema.NullOr(
      Schema.Struct({ databaseSizeBytes: Schema.optional(Schema.NullOr(Schema.Number)) }),
    ),
  ),
  dimensions: Schema.Struct({ databaseId: Schema.String }),
})

const StorageWire = Schema.Struct({
  d1StorageAdaptiveGroups: Schema.optional(Schema.NullOr(Schema.Array(StorageGroupWire))),
})

export interface D1Summary {
  readonly id: string
  readonly name: string
  readonly version: string | undefined
  readonly createdAt: string | undefined
  readonly numTables: number | undefined
  /** Size as the account API reports it; `D1Stats.sizeBytes` is the analytics view of the same. */
  readonly fileSize: number | undefined
}

export interface D1Stat {
  readonly databaseId: string
  readonly readQueries: number
  readonly writeQueries: number
  readonly rowsRead: number
  readonly rowsWritten: number
  readonly p90Ms: number | undefined
  readonly sizeBytes: number | undefined
}

export interface D1Shape {
  readonly list: Effect.Effect<ReadonlyArray<D1Summary>, CloudflareApiError>
  readonly stats: (params: {
    readonly from: number
    readonly to: number
  }) => Effect.Effect<ReadonlyMap<string, D1Stat>, CloudflareApiError>
}

export class D1 extends Context.Service<D1, D1Shape>()("kvwn/D1") {}

const ANALYTICS_QUERY = `query D1Analytics($accountTag: string!, $start: Date, $end: Date) {
  viewer { accounts(filter: { accountTag: $accountTag }) {
    d1AnalyticsAdaptiveGroups(
      limit: 1000
      filter: { date_geq: $start, date_leq: $end }
      orderBy: [sum_readQueries_DESC]
    ) {
      sum { readQueries writeQueries rowsRead rowsWritten }
      quantiles { queryBatchTimeMsP90 }
      dimensions { databaseId }
    }
  } }
}`

const STORAGE_QUERY = `query D1Storage($accountTag: string!, $start: Date, $end: Date) {
  viewer { accounts(filter: { accountTag: $accountTag }) {
    d1StorageAdaptiveGroups(limit: 1000, filter: { date_geq: $start, date_leq: $end }) {
      max { databaseSizeBytes }
      dimensions { databaseId }
    }
  } }
}`

const nn = <T>(v: T | null | undefined): T | undefined => (v === null ? undefined : v)
/** The D1 datasets filter on `date`, not `datetime`. */
const day = (ms: number) => new Date(ms).toISOString().slice(0, 10)

export const layerD1 = Layer.effect(
  D1,
  Effect.gen(function* () {
    const api = yield* CloudflareApi
    const analytics = yield* Analytics

    const list = api.get("/d1/database", Schema.Array(DatabaseWire)).pipe(
      Effect.map((dbs) =>
        dbs.map(
          (d): D1Summary => ({
            id: d.uuid,
            name: d.name,
            version: nn(d.version),
            createdAt: nn(d.created_at),
            numTables: nn(d.num_tables),
            fileSize: nn(d.file_size),
          }),
        ),
      ),
    )

    const stats = (params: { from: number; to: number }) =>
      Effect.gen(function* () {
        const variables = { start: day(params.from), end: day(params.to) }
        const a = yield* analytics.account({ query: ANALYTICS_QUERY, variables }, AnalyticsWire)
        const s = yield* analytics.account({ query: STORAGE_QUERY, variables }, StorageWire)

        const out = new Map<string, D1Stat>()
        for (const g of a.d1AnalyticsAdaptiveGroups ?? []) {
          out.set(g.dimensions.databaseId, {
            databaseId: g.dimensions.databaseId,
            readQueries: nn(g.sum?.readQueries) ?? 0,
            writeQueries: nn(g.sum?.writeQueries) ?? 0,
            rowsRead: nn(g.sum?.rowsRead) ?? 0,
            rowsWritten: nn(g.sum?.rowsWritten) ?? 0,
            p90Ms: nn(g.quantiles?.queryBatchTimeMsP90),
            sizeBytes: undefined,
          })
        }
        for (const g of s.d1StorageAdaptiveGroups ?? []) {
          const id = g.dimensions.databaseId
          const prev = out.get(id)
          const size = nn(g.max?.databaseSizeBytes)
          out.set(
            id,
            prev
              ? { ...prev, sizeBytes: size }
              : {
                  databaseId: id,
                  readQueries: 0,
                  writeQueries: 0,
                  rowsRead: 0,
                  rowsWritten: 0,
                  p90Ms: undefined,
                  sizeBytes: size,
                },
          )
        }
        return out as ReadonlyMap<string, D1Stat>
      })

    return { list, stats }
  }),
)
