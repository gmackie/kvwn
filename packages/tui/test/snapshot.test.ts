/** The snapshot's queue pane, against stubbed services. */
import {
  CloudflareApiError,
  D1,
  type QueueBacklog,
  type QueueSummary,
  Queues,
  Telemetry,
  Workers,
} from "@kvwn/core"
import { Effect, Layer } from "effect"
import { describe, expect, it } from "vitest"
import { MAX_EXACT_BACKLOGS, snapshot } from "../src/snapshot.ts"

const queue = (id: string): QueueSummary => ({
  id,
  name: id,
  createdOn: undefined,
  modifiedOn: undefined,
  producerCount: 1,
  producers: [],
  consumers: [],
  deliveryDelay: 0,
  retentionPeriod: 345600,
})

const run = (
  queues: ReadonlyArray<QueueSummary>,
  metrics: (id: string) => Effect.Effect<QueueBacklog, CloudflareApiError>,
) => {
  const calls: Array<string> = []
  const layer = Layer.mergeAll(
    Layer.succeed(Workers, {
      list: Effect.succeed([]),
      settings: () => Effect.die("unused"),
      deployments: () => Effect.die("unused"),
      versions: () => Effect.die("unused"),
    } as unknown as Workers["Service"]),
    Layer.succeed(Telemetry, {
      fleetStats: () => Effect.succeed(new Map()),
    } as unknown as Telemetry["Service"]),
    Layer.succeed(Queues, {
      list: Effect.succeed(queues),
      stats: () => Effect.succeed(new Map()),
      metrics: (id: string) => {
        calls.push(id)
        return metrics(id)
      },
    } as unknown as Queues["Service"]),
    Layer.succeed(D1, {
      list: Effect.succeed([]),
      stats: () => Effect.succeed(new Map()),
    } as unknown as D1["Service"]),
  )
  return Effect.runPromise(Effect.provide(snapshot({ from: 0, to: 1 }), layer)).then((s) => ({
    s,
    calls,
  }))
}

describe("snapshot, queue pane", () => {
  it("collects the exact backlog of every queue", async () => {
    const { s } = await run([queue("a"), queue("b")], (id) =>
      Effect.succeed({ count: id === "a" ? 3 : 0, bytes: 0, oldestMessageMs: undefined }),
    )
    expect(s.queues.ok).toBe(true)
    if (!s.queues.ok) return
    expect(s.queues.data.backlogs?.get("a")?.count).toBe(3)
    expect(s.queues.data.backlogs?.get("b")?.count).toBe(0)
  })

  it("drops only the queue whose backlog failed, and keeps the pane", async () => {
    const { s } = await run([queue("a"), queue("b")], (id) =>
      id === "a"
        ? Effect.fail(
            new CloudflareApiError({ status: 500, message: "boom", endpoint: "/queues/a/metrics" }),
          )
        : Effect.succeed({ count: 2, bytes: 0, oldestMessageMs: undefined }),
    )
    expect(s.queues.ok).toBe(true)
    if (!s.queues.ok) return
    expect(s.queues.data.backlogs?.has("a")).toBe(false)
    expect(s.queues.data.backlogs?.get("b")?.count).toBe(2)
  })

  it("stops at the cap rather than issuing one call per queue without limit", async () => {
    const many = Array.from({ length: MAX_EXACT_BACKLOGS + 7 }, (_, i) => queue(`q${i}`))
    const { calls } = await run(many, () =>
      Effect.succeed({ count: 0, bytes: 0, oldestMessageMs: undefined }),
    )
    expect(calls.length).toBe(MAX_EXACT_BACKLOGS)
  })
})
