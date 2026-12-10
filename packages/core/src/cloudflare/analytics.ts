/**
 * Cloudflare's GraphQL Analytics API.
 *
 * Queue and D1 metrics live here, not in the Workers Observability query API, and this is the one
 * endpoint kvwn calls that is not account-relative: `POST /client/v4/graphql`, with the account
 * passed as a filter rather than in the path. `CloudflareApi.raw` passes an absolute URL through
 * authenticated, so this needs no new method on the seam — see `docs/dev/embedding.md`.
 *
 * It also cannot go through `get`/`post`: those decode Cloudflare's `{success, errors, result}`
 * envelope, and a GraphQL response has none of those fields.
 */
import { Context, Effect, Layer, Schema } from "effect"
import { HttpClientRequest } from "effect/http"
import { CloudflareApiError } from "../errors.ts"
import { CLOUDFLARE_API_BASE, CloudflareApi, type ResultSchema } from "./api.ts"

export const GRAPHQL_URL = `${CLOUDFLARE_API_BASE}/graphql`
/** Endpoint label carried on errors, matching the account-relative style of every other path. */
export const GRAPHQL_ENDPOINT = "/graphql"

const GraphQLMessage = Schema.Struct({ message: Schema.String })
const GraphQLBody = Schema.Struct({
  data: Schema.optional(Schema.Unknown),
  errors: Schema.optional(Schema.NullOr(Schema.Array(GraphQLMessage))),
})

export interface AnalyticsQuery {
  readonly query: string
  readonly variables?: Record<string, unknown>
}

export interface AnalyticsShape {
  /** The account these queries are filtered to; supplied as `$accountTag`. */
  readonly accountTag: string
  /**
   * Run a query and decode `data.viewer.accounts[0]` with `schema`. `$accountTag` is supplied
   * automatically. An account with no rows yields `{}`, which every dataset schema reads as empty —
   * "no data" is a successful answer here, never an error.
   */
  readonly account: <A>(
    q: AnalyticsQuery,
    schema: ResultSchema<A>,
  ) => Effect.Effect<A, CloudflareApiError>
}

export class Analytics extends Context.Service<Analytics, AnalyticsShape>()("kvwn/Analytics") {}

export const layerAnalytics = Layer.effect(
  Analytics,
  Effect.gen(function* () {
    const api = yield* CloudflareApi

    const fail = (status: number, message: string) =>
      new CloudflareApiError({ status, message, endpoint: GRAPHQL_ENDPOINT })

    const account: AnalyticsShape["account"] = (q, schema) =>
      Effect.gen(function* () {
        const request = HttpClientRequest.post(GRAPHQL_URL).pipe(
          HttpClientRequest.bodyJsonUnsafe({
            query: q.query,
            variables: { accountTag: api.accountId, ...q.variables },
          }),
        )
        const response = yield* api.raw(request)
        const json = yield* response.json.pipe(
          Effect.mapError((e) =>
            fail(response.status, `invalid JSON from Cloudflare: ${e.message}`),
          ),
        )
        const body = yield* Schema.decodeUnknownEffect(GraphQLBody)(json).pipe(
          Effect.mapError((e) =>
            fail(response.status, `unexpected GraphQL response: ${e.message}`),
          ),
        )
        // GraphQL answers 200 with an `errors` array, so the status alone never reveals a failure.
        const errors = body.errors ?? []
        if (errors.length > 0) {
          return yield* fail(response.status, errors.map((e) => e.message).join("; "))
        }
        const accounts = (
          body.data as { viewer?: { accounts?: ReadonlyArray<unknown> } } | null | undefined
        )?.viewer?.accounts
        return yield* Schema.decodeUnknownEffect(schema)(accounts?.[0] ?? {}).pipe(
          Effect.mapError((e) =>
            fail(response.status, `result did not match schema: ${e.message}`),
          ),
        )
      })

    return { accountTag: api.accountId, account }
  }),
)
