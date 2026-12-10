import { Effect, Layer } from "effect"
import { describe, expect, it } from "vitest"
import { layerAnalytics } from "../src/cloudflare/analytics.ts"
import { layerQueues, Queues } from "../src/cloudflare/queues.ts"
import { type FixtureRoute, fixtureLayer, loadFixture } from "./helpers.ts"

const MAIN = "aaaa1111aaaa1111aaaa1111aaaa1111"
const RETRY = "bbbb2222bbbb2222bbbb2222bbbb2222"

/** Both stats queries POST to /graphql, so the fixture is chosen by which dataset the body names. */
const graphqlRouter =
  (ops: unknown, backlog: unknown): FixtureRoute =>
  (body: string) =>
    body.includes("queueBacklogAdaptiveGroups") ? { body: backlog } : { body: ops }

const layerFor = async (extra: Record<string, FixtureRoute> = {}) => {
  const ops = (await loadFixture("gql-queue-ops")).body
  const backlog = (await loadFixture("gql-queue-backlog")).body
  const base = fixtureLayer({
    "GET /queues": await loadFixture("queues"),
    [`GET /queues/${MAIN}/metrics`]: await loadFixture("queue-metrics"),
    [`GET /queues/${RETRY}/metrics`]: await loadFixture("queue-metrics-empty"),
    "POST /graphql": graphqlRouter(ops, backlog),
    ...extra,
  })
  return layerQueues.pipe(
    Layer.provide(Layer.mergeAll(base, layerAnalytics.pipe(Layer.provide(base)))),
  )
}

const run = async <A, E>(
  layer: Layer.Layer<Queues, E>,
  f: (q: Queues["Service"]) => Effect.Effect<A, E>,
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      return yield* f(yield* Queues)
    }).pipe(Effect.provide(layer)),
  )

describe("Queues.list", () => {
  it("normalizes queues with their consumer settings", async () => {
    const list = await run(await layerFor(), (q) => q.list)
    expect(list.length).toBe(3)
    const main = list[0]!
    expect(main.name).toBe("ingest-main")
    expect(main.producers).toEqual(["api-edge", "web-front"])
    expect(main.producerCount).toBe(2)
    expect(main.consumers[0]?.script).toBe("ingest-worker")
    expect(main.consumers[0]?.batchSize).toBe(10)
    expect(main.consumers[0]?.maxConcurrency).toBe(4)
    expect(main.retentionPeriod).toBe(345600)
  })

  it("keeps a null max_concurrency as undefined rather than zero", async () => {
    const list = await run(await layerFor(), (q) => q.list)
    expect(list[1]?.consumers[0]?.maxConcurrency).toBeUndefined()
    expect(list[1]?.consumers[0]?.retryDelay).toBe(60)
  })

  it("surfaces a queue with no consumer, which is why messages pile up", async () => {
    const list = await run(await layerFor(), (q) => q.list)
    const dlq = list.find((q) => q.name === "ingest-dlq")!
    expect(dlq.consumers).toEqual([])
    expect(dlq.producerCount).toBe(0)
  })
})

describe("Queues.metrics", () => {
  it("reports the exact point-in-time backlog", async () => {
    const m = await run(await layerFor(), (q) => q.metrics(MAIN))
    expect(m.count).toBe(240)
    expect(m.bytes).toBe(182400)
    expect(m.oldestMessageMs).toBe(1767225610000)
  })

  it("reads a zero oldest-message stamp as no message, not as the epoch", async () => {
    const m = await run(await layerFor(), (q) => q.metrics(RETRY))
    expect(m.count).toBe(0)
    expect(m.oldestMessageMs).toBeUndefined()
  })
})

describe("Queues.stats", () => {
  const window = {
    from: Date.parse("2026-09-15T10:00:00Z"),
    to: Date.parse("2026-09-15T11:00:00Z"),
  }

  it("splits one queue's operations into writes, reads and deletes", async () => {
    const stats = await run(await layerFor(), (q) => q.stats(window))
    const main = stats.get(MAIN)!
    expect(main.writes).toBe(2050)
    expect(main.reads).toBe(2116)
    expect(main.deletes).toBe(2130)
    expect(main.bytes).toBe(1402000 + 1413000 + 1405000)
  })

  it("averages lag over consume operations only, ignoring the zero on writes", async () => {
    const stats = await run(await layerFor(), (q) => q.stats(window))
    expect(stats.get(MAIN)!.lagMs).toBeCloseTo(7641, 5)
    expect(stats.get(RETRY)!.lagMs).toBeCloseTo(557350, 5)
  })

  it("counts dead-lettered deletes separately from successful ones", async () => {
    const stats = await run(await layerFor(), (q) => q.stats(window))
    expect(stats.get(RETRY)!.dlq).toBe(6)
    expect(stats.get(MAIN)!.dlq).toBe(0)
  })

  it("merges the sampled backlog in from the second query", async () => {
    const stats = await run(await layerFor(), (q) => q.stats(window))
    expect(stats.get(MAIN)!.backlogMessages).toBe(1180)
    expect(stats.get(RETRY)!.backlogMessages).toBe(0)
  })

  it("asks for the window as ISO timestamps", async () => {
    const calls: Array<string> = []
    const bodies: Array<string> = []
    const ops = (await loadFixture("gql-queue-ops")).body
    const backlog = (await loadFixture("gql-queue-backlog")).body
    const base = fixtureLayer(
      {
        "POST /graphql": (body: string) => {
          bodies.push(body)
          return body.includes("queueBacklogAdaptiveGroups") ? { body: backlog } : { body: ops }
        },
      },
      calls,
    )
    const layer = layerQueues.pipe(
      Layer.provide(Layer.mergeAll(base, layerAnalytics.pipe(Layer.provide(base)))),
    )
    await run(layer, (q) => q.stats(window))
    const sent = JSON.parse(bodies[0] ?? "{}") as { variables?: Record<string, unknown> }
    expect(sent.variables?.start).toBe("2026-09-15T10:00:00.000Z")
    expect(bodies.length).toBe(2)
  })
})
