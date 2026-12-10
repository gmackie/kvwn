import { Effect, Layer } from "effect"
import { describe, expect, it } from "vitest"
import { layerTelemetry, Telemetry, type TelemetryQuery } from "../src/cloudflare/telemetry.ts"
import { type FixtureRoute, fixtureLayer, loadFixture } from "./helpers.ts"

const QUERY = "POST /workers/observability/telemetry/query"
const from = Date.parse("2026-09-09T10:30:00Z")
const to = Date.parse("2026-09-09T11:30:00Z")

const A = "a1f3c9e2d4b5a6c7"
const B = "b2e4d0f3a5c6b7d8"
const E = "e5b7a3c6d8f9e0a1"

/** Dispatch on queryId so one route can serve every telemetry call. */
const telemetryRoute = async (
  overrides: Record<string, (q: TelemetryQuery) => { status?: number; body: unknown }> = {},
  bodies: Array<TelemetryQuery> = [],
): Promise<FixtureRoute> => {
  const fixtures: Record<string, { status?: number; body: unknown }> = {
    "kvwn-events": await loadFixture("telemetry-events.synthetic"),
    "kvwn-events-hydrate": await loadFixture("telemetry-events-hydrate.synthetic"),
    "kvwn-events-logs": { body: { success: true, errors: [], result: { events: { events: [] } } } },
    "kvwn-error-sample-hydrate": await loadFixture("telemetry-events-hydrate.synthetic"),
    "kvwn-error-groups": await loadFixture("telemetry-error-groups.synthetic"),
    "kvwn-error-groups-message": await loadFixture("telemetry-error-groups-message.synthetic"),
    "kvwn-error-times": await loadFixture("telemetry-error-times.synthetic"),
    "kvwn-error-sample": await loadFixture("telemetry-events.synthetic"),
    "kvwn-fleet-requests": await loadFixture("telemetry-fleet-requests.synthetic"),
    "kvwn-fleet-errors": await loadFixture("telemetry-fleet-errors.synthetic"),
  }
  const allRows = (fixtures["kvwn-events"]!.body as EventsBody).result.events.events
  return (raw: string) => {
    const q = JSON.parse(raw) as TelemetryQuery
    bodies.push(q)
    const override = overrides[q.queryId]
    if (override) return override(q)
    if (q.queryId === "kvwn-error-sample") {
      // Emulate the server: rows whose $metadata.error matches, plus the rest of their invocation.
      const f = (q.parameters.filters ?? []).find((x) => "key" in x && x.key === "$metadata.error")
      const wanted = f && "value" in f ? f.value : undefined
      if (wanted === undefined) {
        return { body: { success: true, errors: [], result: { events: { events: [] } } } }
      }
      const ids = new Set(
        allRows.filter((r) => r.$metadata.error === wanted).map((r) => r.$metadata.requestId),
      )
      const rows = allRows.filter((r) => ids.has(r.$metadata.requestId))
      return { body: { success: true, errors: [], result: { events: { events: rows } } } }
    }
    const fx = fixtures[q.queryId]
    if (!fx) throw new Error(`no telemetry fixture for queryId ${q.queryId}`)
    return fx
  }
}

interface EventsBody {
  result: {
    events: { events: Array<{ $metadata: { requestId: string; error?: string; type: string } }> }
  }
}

const run = async <A, E>(
  route: FixtureRoute,
  f: (t: Telemetry["Service"]) => Effect.Effect<A, E>,
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      return yield* f(yield* Telemetry)
    }).pipe(Effect.provide(layerTelemetry.pipe(Layer.provide(fixtureLayer({ [QUERY]: route }))))),
  )

const filtersOf = (q: TelemetryQuery) => q.parameters.filters ?? []

describe("Telemetry.events", () => {
  it("builds an events query scoped to the worker", async () => {
    const bodies: Array<TelemetryQuery> = []
    await run(await telemetryRoute({}, bodies), (t) => t.events({ worker: "demo-shop", from, to }))
    const q = bodies[0]!
    expect(q.queryId).toBe("kvwn-events")
    expect(q.view).toBe("events")
    expect(q.timeframe).toEqual({ from, to })
    expect(q.parameters.datasets).toEqual(["cloudflare-workers"])
    expect(q.limit).toBeLessThanOrEqual(2000)
    expect(filtersOf(q)).toContainEqual({
      kind: "filter",
      key: "$metadata.service",
      operation: "eq",
      type: "string",
      value: "demo-shop",
    })
  })

  it("assembles one invocation per requestId, newest first", async () => {
    const { invocations, nextCursor } = await run(await telemetryRoute(), (t) =>
      t.events({ worker: "demo-shop", from, to }),
    )
    expect(nextCursor).toBeUndefined()
    expect(invocations.map((i) => i.requestId)).toEqual([
      A,
      B,
      "c3f5e1a4b6d7c8e9",
      "d4a6f2b5c7e8d9f0",
      E,
    ])
    const a = invocations[0]!
    expect(a).toMatchObject({
      worker: "demo-shop",
      timestamp: "2026-09-09T11:25:00.000Z",
      versionId: "6f2c1b8e-0000-4000-8000-00000000abcd",
      trigger: {
        type: "fetch",
        method: "GET",
        url: "https://demo-shop.example.com/api/orders?limit=5",
        path: "/api/orders",
      },
      outcome: "ok",
      status: 200,
      colo: "SJC",
      durationMs: 12,
      cpuTimeMs: 3,
      wallTimeMs: 12,
      source: "observability",
      exceptions: [],
    })
    expect(a.logs).toEqual([
      {
        level: "info",
        timestamp: "2026-09-09T11:25:00.003Z",
        message: ["order fetched", { orderId: "ord_123" }],
      },
      { level: "warn", timestamp: "2026-09-09T11:25:00.005Z", message: ["cache miss"] },
    ])
  })

  it("turns error-level rows with $metadata.error into exceptions with parsed frames", async () => {
    const { invocations } = await run(await telemetryRoute(), (t) =>
      t.events({ worker: "demo-shop", from, to }),
    )
    const b = invocations.find((i) => i.requestId === B)!
    expect(b.outcome).toBe("exception")
    expect(b.status).toBe(500)
    expect(b.trigger).toMatchObject({ type: "fetch", method: "POST", path: "/api/checkout" })
    expect(b.logs.map((l) => l.message)).toEqual([["checkout start"]])
    expect(b.exceptions.length).toBe(1)
    const ex = b.exceptions[0]!
    expect(ex.name).toBe("TypeError")
    expect(ex.message).toBe("Cannot read properties of undefined (reading 'total')")
    expect(ex.stack).toContain("at computeTotal (worker.js:412:27)")
    expect(ex.frames[0]).toEqual({
      raw: "at computeTotal (worker.js:412:27)",
      fn: "computeTotal",
      file: "worker.js",
      line: 412,
      column: 27,
      resolved: false,
    })
  })

  it("maps scheduled and queue triggers", async () => {
    const { invocations } = await run(await telemetryRoute(), (t) =>
      t.events({ worker: "demo-shop", from, to }),
    )
    expect(invocations[2]!.trigger).toEqual({ type: "scheduled", cron: "*/5 * * * *" })
    expect(invocations[3]!.trigger).toEqual({ type: "queue", queue: "orders-queue" })
  })

  it("hydrates log-only requestIds with a follow-up event query", async () => {
    const bodies: Array<TelemetryQuery> = []
    const { invocations } = await run(await telemetryRoute({}, bodies), (t) =>
      t.events({ worker: "demo-shop", from, to }),
    )
    const hydrate = bodies.find((q) => q.queryId === "kvwn-events-hydrate")!
    expect(filtersOf(hydrate)).toContainEqual({
      kind: "group",
      filterCombination: "or",
      filters: [
        { kind: "filter", key: "$metadata.requestId", operation: "eq", type: "string", value: E },
      ],
    })
    const e = invocations.find((i) => i.requestId === E)!
    expect(e.outcome).toBe("ok")
    expect(e.trigger).toMatchObject({ type: "fetch", path: "/health" })
    expect(e.logs.map((l) => l.message)).toEqual([["orphan log line"]])
  })

  it("keeps log-only invocations as unknown when hydration fails", async () => {
    const { invocations } = await run(
      await telemetryRoute({
        "kvwn-events-hydrate": () => ({ status: 400, body: { success: false, errors: [] } }),
      }),
      (t) => t.events({ worker: "demo-shop", from, to }),
    )
    const e = invocations.find((i) => i.requestId === E)!
    expect(e.outcome).toBe("unknown")
    expect(e.trigger.type).toBe("unknown")
  })

  it("translates status/path/requestId/search into filters", async () => {
    const bodies: Array<TelemetryQuery> = []
    const route = await telemetryRoute({}, bodies)
    await run(route, (t) =>
      t.events({
        worker: "demo-shop",
        from,
        to,
        status: "error",
        path: "/api/*",
        requestId: B,
        search: "checkout",
      }),
    )
    const q = bodies[0]!
    const filters = filtersOf(q)
    expect(filters).toContainEqual({
      kind: "filter",
      key: "$workers.event.request.url",
      operation: "includes",
      type: "string",
      value: "/api/",
    })
    expect(filters).toContainEqual({
      kind: "filter",
      key: "$metadata.requestId",
      operation: "eq",
      type: "string",
      value: B,
    })
    expect(q.parameters.needle).toEqual({ value: "checkout", isRegex: false, matchCase: false })
    const group = filters.find((f) => "filters" in f)
    expect(group).toEqual({
      kind: "group",
      filterCombination: "or",
      filters: [
        { kind: "filter", key: "$workers.outcome", operation: "neq", type: "string", value: "ok" },
        {
          kind: "filter",
          key: "$workers.event.response.status",
          operation: "gte",
          type: "number",
          value: 500,
        },
      ],
    })
    expect(q.parameters.filterCombination).toBe("and")

    bodies.length = 0
    await run(route, (t) => t.events({ worker: "demo-shop", from, to, status: 404 }))
    expect(filtersOf(bodies[0]!)).toContainEqual({
      kind: "filter",
      key: "$workers.event.response.status",
      operation: "eq",
      type: "number",
      value: 404,
    })
  })

  it("expands a status class (5xx) into a gte/lt range", async () => {
    const bodies: Array<TelemetryQuery> = []
    const route = await telemetryRoute({}, bodies)
    await run(route, (t) => t.events({ worker: "demo-shop", from, to, status: "5xx" }))
    const filters = filtersOf(bodies[0]!)
    expect(filters).toContainEqual({
      kind: "filter",
      key: "$workers.event.response.status",
      operation: "gte",
      type: "number",
      value: 500,
    })
    expect(filters).toContainEqual({
      kind: "filter",
      key: "$workers.event.response.status",
      operation: "lt",
      type: "number",
      value: 600,
    })
  })

  it("follows the offset cursor until limit is reached", async () => {
    const base = (await loadFixture("telemetry-events.synthetic")).body as {
      result: { events: { events: Array<Record<string, unknown>> } }
    }
    const rows = base.result.events.events
    const eventRows = rows.filter(
      (r) => (r.$metadata as { type: string }).type === "cf-worker-event",
    )
    const page = (subset: Array<Record<string, unknown>>, cursor?: string) => ({
      body: {
        success: true,
        errors: [],
        result: { events: { events: subset, count: subset.length, cursor } },
      },
    })
    const bodies: Array<TelemetryQuery> = []
    const route = await telemetryRoute(
      {
        "kvwn-events": (q) =>
          q.offset === undefined
            ? page(eventRows.slice(0, 2), "cursor-1")
            : q.offset === "cursor-1"
              ? page(eventRows.slice(2, 4), "cursor-2")
              : page([]),
      },
      bodies,
    )
    const all = await run(route, (t) => t.events({ worker: "demo-shop", from, to, limit: 10 }))
    expect(all.invocations.length).toBe(4)
    expect(all.nextCursor).toBeUndefined()
    expect(bodies.filter((b) => b.queryId === "kvwn-events").map((b) => b.offset)).toEqual([
      undefined,
      "cursor-1",
      "cursor-2",
    ])

    bodies.length = 0
    const limited = await run(route, (t) => t.events({ worker: "demo-shop", from, to, limit: 2 }))
    expect(limited.invocations.length).toBe(2)
    expect(limited.nextCursor).toBe("cursor-1")
    expect(bodies.filter((b) => b.queryId === "kvwn-events").length).toBe(1)

    bodies.length = 0
    await run(route, (t) => t.events({ worker: "demo-shop", from, to, cursor: "cursor-1", limit: 2 }))
    expect(bodies[0]!.offset).toBe("cursor-1")
  })
})

describe("Telemetry.errorGroups", () => {
  it("groups error logs by message with counts, times, and a sample", async () => {
    const bodies: Array<TelemetryQuery> = []
    const groups = await run(await telemetryRoute({}, bodies), (t) =>
      t.errorGroups({ worker: "demo-shop", from, to, top: 2 }),
    )
    const grouped = bodies.find((b) => b.queryId === "kvwn-error-groups")!
    expect(grouped.view).toBe("calculations")
    expect(grouped.parameters.calculations).toEqual([{ operator: "count", alias: "count" }])
    expect(grouped.parameters.groupBys).toEqual([{ type: "string", value: "$metadata.error" }])
    expect(filtersOf(grouped)).toContainEqual({
      kind: "filter",
      key: "$metadata.level",
      operation: "eq",
      type: "string",
      value: "error",
    })
    expect(filtersOf(grouped)).toContainEqual({
      kind: "filter",
      key: "$metadata.service",
      operation: "eq",
      type: "string",
      value: "demo-shop",
    })

    expect(groups.length).toBe(2)
    expect(groups[0]).toMatchObject({
      message: "TypeError: Cannot read properties of undefined (reading 'total')",
      count: 12,
      // min/max(timestamp) returns no aggregates, so times come from the sample and are
      // reported as approximate. Verified live 2026-09-10.
      timesKnown: false,
    })
    expect(groups[0]!.sampleRequestIds).toEqual([B])
    expect(groups[0]!.sample?.requestId).toBe(B)
    expect(groups[1]).toMatchObject({ message: "Error: upstream timeout after 10000ms", count: 3 })

    const sample = bodies.find((b) => b.queryId === "kvwn-error-sample")!
    expect(sample.limit).toBeGreaterThanOrEqual(1)
    expect(filtersOf(sample)).toContainEqual({
      kind: "filter",
      key: "$metadata.error",
      operation: "eq",
      type: "string",
      value: "TypeError: Cannot read properties of undefined (reading 'total')",
    })
  })

  it("falls back to $metadata.message for error logs without an error field", async () => {
    const bodies: Array<TelemetryQuery> = []
    const groups = await run(await telemetryRoute({}, bodies), (t) =>
      t.errorGroups({ worker: "demo-shop", from, to, top: 10 }),
    )
    const fallback = bodies.find((b) => b.queryId === "kvwn-error-groups-message")!
    expect(fallback.parameters.groupBys).toEqual([{ type: "string", value: "$metadata.message" }])
    expect(filtersOf(fallback)).toContainEqual({
      kind: "filter",
      key: "$metadata.error",
      operation: "is_null",
      type: "string",
    })
    expect(groups.map((g) => g.message)).toEqual([
      "TypeError: Cannot read properties of undefined (reading 'total')",
      "Error: upstream timeout after 10000ms",
      "Payment provider returned 402",
    ])
  })

  it("survives a failing first/last-seen query by using the sample timestamp", async () => {
    const groups = await run(
      await telemetryRoute({
        "kvwn-error-times": () => ({ status: 400, body: { success: false, errors: [] } }),
      }),
      (t) => t.errorGroups({ worker: "demo-shop", from, to, top: 1 }),
    )
    expect(groups[0]!.lastSeen).toBe("2026-09-09T11:23:20.000Z")
    expect(groups[0]!.firstSeen).toBe("2026-09-09T11:23:20.000Z")
  })
})

describe("Telemetry.fleetStats", () => {
  it("combines request, error, and p99 calculations per service", async () => {
    const bodies: Array<TelemetryQuery> = []
    const stats = await run(await telemetryRoute({}, bodies), (t) => t.fleetStats({ from, to }))
    expect(stats.get("demo-shop")).toEqual({ requests: 1840, errors: 17, p99Ms: 412.5 })
    expect(stats.get("example-store-web")).toEqual({ requests: 320, errors: 0, p99Ms: 98 })
    expect(stats.get("kumo")).toEqual({ requests: 5, errors: 1, p99Ms: 7 })
    expect(bodies.map((b) => b.queryId).sort()).toEqual([
      "kvwn-fleet-errors",
      "kvwn-fleet-requests",
    ])
    const req = bodies.find((b) => b.queryId === "kvwn-fleet-requests")!
    expect(req.parameters.groupBys).toEqual([{ type: "string", value: "$metadata.service" }])
    expect(req.parameters.calculations).toEqual([
      { operator: "count", alias: "requests" },
      { key: "$workers.wallTimeMs", operator: "p99", keyType: "number", alias: "p99" },
    ])
    expect(filtersOf(req)).toContainEqual({
      kind: "filter",
      key: "$metadata.type",
      operation: "eq",
      type: "string",
      value: "cf-worker-event",
    })
    const err = bodies.find((b) => b.queryId === "kvwn-fleet-errors")!
    expect(filtersOf(err)).toContainEqual({
      kind: "filter",
      key: "$workers.outcome",
      operation: "neq",
      type: "string",
      value: "ok",
    })
  })

  it("surfaces auth failures as CloudflareApiError with isAuthError", async () => {
    const err = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* (yield* Telemetry).fleetStats({ from, to })
      }).pipe(
        Effect.flip,
        Effect.provide(
          layerTelemetry.pipe(
            Layer.provide(
              fixtureLayer({
                [QUERY]: {
                  status: 403,
                  body: {
                    success: false,
                    errors: [{ code: 10000, message: "Authentication error" }],
                  },
                },
              }),
            ),
          ),
        ),
      ),
    )
    expect(err._tag).toBe("CloudflareApiError")
    expect(err.isAuthError).toBe(true)
  })
})
