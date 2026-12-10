import { Effect, Layer } from "effect"
import { describe, expect, it } from "vitest"
import { layerAnalytics } from "../src/cloudflare/analytics.ts"
import { D1, layerD1 } from "../src/cloudflare/d1.ts"
import { type FixtureRoute, fixtureLayer, loadFixture } from "./helpers.ts"

const PRIMARY = "11111111-1111-4111-8111-111111111111"
const SESSIONS = "22222222-2222-4222-8222-222222222222"
const CACHE = "33333333-3333-4333-8333-333333333333"
/** Present in the storage dataset but not the analytics one. */
const STORAGE_ONLY = "44444444-4444-4444-8444-444444444444"

const layerFor = async () => {
  const analytics = (await loadFixture("gql-d1-analytics")).body
  const storage = (await loadFixture("gql-d1-storage")).body
  const router: FixtureRoute = (body: string) =>
    body.includes("d1StorageAdaptiveGroups") ? { body: storage } : { body: analytics }
  const base = fixtureLayer({
    "GET /d1/database": await loadFixture("d1-databases"),
    "POST /graphql": router,
  })
  return layerD1.pipe(Layer.provide(Layer.mergeAll(base, layerAnalytics.pipe(Layer.provide(base)))))
}

const run = async <A, E>(layer: Layer.Layer<D1, E>, f: (d: D1["Service"]) => Effect.Effect<A, E>) =>
  Effect.runPromise(
    Effect.gen(function* () {
      return yield* f(yield* D1)
    }).pipe(Effect.provide(layer)),
  )

const window = { from: Date.parse("2026-09-14T10:00:00Z"), to: Date.parse("2026-09-15T11:00:00Z") }

describe("D1.list", () => {
  it("normalizes databases", async () => {
    const list = await run(await layerFor(), (d) => d.list)
    expect(list.length).toBe(3)
    expect(list[0]).toMatchObject({ id: PRIMARY, name: "primary-store", numTables: 12 })
  })
})

describe("D1.stats", () => {
  it("returns query volume and latency per database", async () => {
    const stats = await run(await layerFor(), (d) => d.stats(window))
    const primary = stats.get(PRIMARY)!
    expect(primary.readQueries).toBe(4210)
    expect(primary.writeQueries).toBe(180)
    expect(primary.rowsRead).toBe(42600)
    expect(primary.p90Ms).toBe(0.7)
  })

  it("merges storage size onto the analytics row", async () => {
    const stats = await run(await layerFor(), (d) => d.stats(window))
    expect(stats.get(PRIMARY)!.sizeBytes).toBe(12582912)
    expect(stats.get(SESSIONS)!.sizeBytes).toBe(4194304)
  })

  it("keeps a database that only storage knows about", async () => {
    const stats = await run(await layerFor(), (d) => d.stats(window))
    const only = stats.get(STORAGE_ONLY)!
    expect(only.sizeBytes).toBe(409600)
    expect(only.readQueries).toBe(0)
  })

  it("leaves size undefined when storage has no row for a database", async () => {
    const stats = await run(await layerFor(), (d) => d.stats(window))
    expect(stats.get(CACHE)!.sizeBytes).toBeUndefined()
    expect(stats.get(CACHE)!.rowsRead).toBe(2950)
  })

  it("filters the D1 datasets by date, which is what they accept", async () => {
    const bodies: Array<string> = []
    const analytics = (await loadFixture("gql-d1-analytics")).body
    const storage = (await loadFixture("gql-d1-storage")).body
    const base = fixtureLayer({
      "POST /graphql": (body: string) => {
        bodies.push(body)
        return body.includes("d1StorageAdaptiveGroups") ? { body: storage } : { body: analytics }
      },
    })
    const layer = layerD1.pipe(
      Layer.provide(Layer.mergeAll(base, layerAnalytics.pipe(Layer.provide(base)))),
    )
    await run(layer, (d) => d.stats(window))
    const sent = JSON.parse(bodies[0] ?? "{}") as { variables?: Record<string, unknown> }
    expect(sent.variables?.start).toBe("2026-09-14")
    expect(sent.variables?.end).toBe("2026-09-15")
  })
})
