import { Effect, Layer, Schema } from "effect"
import { describe, expect, it } from "vitest"
import { Analytics, layerAnalytics } from "../src/cloudflare/analytics.ts"
import { fixtureLayer, loadFixture } from "./helpers.ts"

const Wire = Schema.Struct({
  d1StorageAdaptiveGroups: Schema.optional(
    Schema.NullOr(
      Schema.Array(
        Schema.Struct({
          max: Schema.optional(
            Schema.NullOr(Schema.Struct({ databaseSizeBytes: Schema.optional(Schema.Number) })),
          ),
          dimensions: Schema.Struct({ databaseId: Schema.String }),
        }),
      ),
    ),
  ),
})

const layerFor = (route: { status?: number; body: unknown }, calls: Array<string> = []) =>
  layerAnalytics.pipe(Layer.provide(fixtureLayer({ "POST /graphql": route }, calls)))

const run = <A, E>(
  layer: Layer.Layer<Analytics, E>,
  f: (a: Analytics["Service"]) => Effect.Effect<A, E>,
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      return yield* f(yield* Analytics)
    }).pipe(Effect.provide(layer)),
  )

const flip = <A, E>(
  layer: Layer.Layer<Analytics, E>,
  f: (a: Analytics["Service"]) => Effect.Effect<A, E>,
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      return yield* f(yield* Analytics)
    }).pipe(Effect.flip, Effect.provide(layer)),
  )

describe("Analytics", () => {
  it("decodes data.viewer.accounts[0] with the caller's schema", async () => {
    const out = await run(layerFor(await loadFixture("gql-d1-storage")), (a) =>
      a.account({ query: "query{}" }, Wire),
    )
    expect(out.d1StorageAdaptiveGroups?.length).toBe(3)
    expect(out.d1StorageAdaptiveGroups?.[0]?.max?.databaseSizeBytes).toBe(12582912)
  })

  it("supplies accountTag so callers never pass the account themselves", async () => {
    const bodies: Array<string> = []
    const layer = layerAnalytics.pipe(
      Layer.provide(
        fixtureLayer({
          "POST /graphql": (body: string) => {
            bodies.push(body)
            return { body: { data: { viewer: { accounts: [{}] } }, errors: null } }
          },
        }),
      ),
    )
    await run(layer, (a) => a.account({ query: "query{}", variables: { start: "x" } }, Wire))
    const sent = JSON.parse(bodies[0] ?? "{}") as { variables?: Record<string, unknown> }
    expect(sent.variables?.accountTag).toBe("acc_test")
    expect(sent.variables?.start).toBe("x")
  })

  it("fails on a GraphQL errors array even though the status is 200", async () => {
    const err = await flip(layerFor(await loadFixture("gql-errors")), (a) =>
      a.account({ query: "query{}" }, Wire),
    )
    expect(err._tag).toBe("CloudflareApiError")
    expect(err.message).toContain("unknown field")
    expect(err.endpoint).toBe("/graphql")
  })

  it("treats an account with no rows as empty data, not a failure", async () => {
    const out = await run(layerFor(await loadFixture("gql-empty")), (a) =>
      a.account({ query: "query{}" }, Wire),
    )
    expect(out.d1StorageAdaptiveGroups ?? undefined).toBeUndefined()
  })
})
