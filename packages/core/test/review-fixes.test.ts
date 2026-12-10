/** Tests for the fixes requested by the Phase 2/3 code review. */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { NodeFileSystem, NodePath } from "@effect/platform-node"
import { Effect, Layer } from "effect"
import { describe, expect, it } from "vitest"
import { type BundleModel, snippetRelativePath, suggestChecks } from "../src/bundle/index.ts"
import {
  layerTelemetry,
  matchesFilters,
  Telemetry,
  type TelemetryQuery,
} from "../src/cloudflare/telemetry.ts"
import { layerKvwnConfigStore } from "../src/config.ts"
import type { Invocation } from "../src/model/invocation.ts"
import { layerRegistry, Registry } from "../src/registry/index.ts"
import { type FixtureRoute, fixtureLayer, loadFixture } from "./helpers.ts"

const QUERY = "POST /workers/observability/telemetry/query"
const from = Date.parse("2026-09-09T10:30:00Z")
const to = Date.parse("2026-09-09T11:30:00Z")

const runT = async <A, E>(
  route: FixtureRoute,
  f: (t: Telemetry["Service"]) => Effect.Effect<A, E>,
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      return yield* f(yield* Telemetry)
    }).pipe(Effect.provide(layerTelemetry.pipe(Layer.provide(fixtureLayer({ [QUERY]: route }))))),
  )

const ok = (result: unknown) => ({ body: { success: true, errors: [], result } })

describe("events: filtered queries re-attach log rows (reverse hydration)", () => {
  it("fetches log rows for the returned invocations when --status is set", async () => {
    const all = (await loadFixture("telemetry-events.synthetic")).body as {
      result: { events: { events: Array<{ $metadata: { type: string; requestId: string } }> } }
    }
    const rows = all.result.events.events
    const eventRows = rows.filter((r) => r.$metadata.type === "cf-worker-event")
    const logRows = rows.filter((r) => r.$metadata.type !== "cf-worker-event")
    const bodies: Array<TelemetryQuery> = []
    const route: FixtureRoute = (raw) => {
      const q = JSON.parse(raw) as TelemetryQuery
      bodies.push(q)
      if (q.queryId === "kvwn-events") return ok({ events: { events: eventRows } })
      if (q.queryId === "kvwn-events-logs") return ok({ events: { events: logRows } })
      return ok({ events: { events: [] } })
    }
    const page = await runT(route, (t) =>
      t.events({ worker: "demo-shop", from, to, status: "error" }),
    )
    expect(bodies.map((b) => b.queryId)).toContain("kvwn-events-logs")
    const logsQuery = bodies.find((b) => b.queryId === "kvwn-events-logs")!
    const f = (logsQuery.parameters.filters ?? []).find(
      (x) => "key" in x && x.key === "$metadata.type",
    )
    // Real log rows are `cf-worker`; the query excludes summaries rather than naming them.
    expect(f && "value" in f ? f.value : undefined).toBe("cf-worker-event")
    expect(f && "operation" in f ? f.operation : undefined).toBe("neq")
    const withLogs = page.invocations.filter((i) => i.logs.length > 0 || i.exceptions.length > 0)
    expect(withLogs.length).toBeGreaterThan(0)
  })

  it("reports a warning instead of silently degrading when the log query fails", async () => {
    const all = (await loadFixture("telemetry-events.synthetic")).body as {
      result: { events: { events: Array<{ $metadata: { type: string } }> } }
    }
    const eventRows = all.result.events.events.filter((r) => r.$metadata.type === "cf-worker-event")
    const route: FixtureRoute = (raw) => {
      const q = JSON.parse(raw) as TelemetryQuery
      if (q.queryId === "kvwn-events") return ok({ events: { events: eventRows } })
      return { status: 500, body: { success: false, errors: [{ code: 1, message: "boom" }] } }
    }
    const page = await runT(route, (t) =>
      t.events({ worker: "demo-shop", from, to, status: "error" }),
    )
    expect(page.warnings?.some((w) => w.includes("log rows"))).toBe(true)
  })
})

describe("events: client-side post-filter guards against ignored server filters", () => {
  it("drops non-failing invocations for status=error even if the server returned them", async () => {
    const events = await loadFixture("telemetry-events.synthetic")
    const page = await runT(
      (raw: string) => {
        const q = JSON.parse(raw) as TelemetryQuery
        if (q.queryId === "kvwn-events") return events
        return ok({ events: { events: [] } })
      },
      (t) => t.events({ worker: "demo-shop", from, to, status: "error" }),
    )
    expect(page.invocations.length).toBeGreaterThan(0)
    for (const i of page.invocations)
      expect(i.outcome !== "ok" || (i.status ?? 0) >= 500).toBe(true)
  })

  it("matchesFilters handles error, exact status, class, and path prefix", () => {
    const inv = (over: Partial<Invocation>): Invocation => ({
      requestId: "r",
      timestamp: "2026-09-09T10:00:00.000Z",
      worker: "w",
      trigger: { type: "fetch", method: "GET", url: "https://x/api/book?x=1", path: "/api/book" },
      outcome: "ok",
      status: 200,
      logs: [],
      exceptions: [],
      source: "observability",
      ...over,
    })
    expect(matchesFilters(inv({}), { status: "error" })).toBe(false)
    expect(matchesFilters(inv({ status: 503 }), { status: "error" })).toBe(true)
    expect(
      matchesFilters(inv({ outcome: "exceededCpu", status: undefined }), { status: "error" }),
    ).toBe(true)
    expect(matchesFilters(inv({ status: 404 }), { status: 404 })).toBe(true)
    expect(matchesFilters(inv({ status: 404 }), { status: "5xx" })).toBe(false)
    expect(matchesFilters(inv({}), { path: "/api/*" })).toBe(true)
    expect(matchesFilters(inv({}), { path: "/api/booking" })).toBe(false)
    expect(matchesFilters(inv({}), { path: "/api/book" })).toBe(true)
    expect(
      matchesFilters(inv({ trigger: { type: "scheduled", cron: "* * * * *" } }), { path: "/api" }),
    ).toBe(false)
  })
})

describe("calculations are selected by alias", () => {
  it("fails loudly when a requested alias is missing from an aliased response", async () => {
    const route: FixtureRoute = (raw) => {
      const q = JSON.parse(raw) as TelemetryQuery
      if (q.queryId === "kvwn-fleet-requests") {
        return ok({
          calculations: [{ alias: "something-else", calculation: "count", aggregates: [] }],
        })
      }
      return ok({ calculations: [{ alias: "errors", calculation: "count", aggregates: [] }] })
    }
    const err = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* (yield* Telemetry).fleetStats({ from, to })
      }).pipe(
        Effect.flip,
        Effect.provide(layerTelemetry.pipe(Layer.provide(fixtureLayer({ [QUERY]: route })))),
      ),
    )
    expect(err._tag).toBe("CloudflareApiError")
    expect(err.message).toContain("alias")
  })

  it("sends aliases on every calculation and reads p99 by alias regardless of order", async () => {
    const bodies: Array<TelemetryQuery> = []
    const route: FixtureRoute = (raw) => {
      const q = JSON.parse(raw) as TelemetryQuery
      bodies.push(q)
      if (q.queryId === "kvwn-fleet-requests") {
        // deliberately reversed order
        return ok({
          calculations: [
            {
              alias: "p99",
              calculation: "p99",
              aggregates: [
                { value: 900, count: 1, groups: [{ key: "$metadata.service", value: "w" }] },
              ],
            },
            {
              alias: "requests",
              calculation: "count",
              aggregates: [
                { value: 10, count: 10, groups: [{ key: "$metadata.service", value: "w" }] },
              ],
            },
          ],
        })
      }
      return ok({
        calculations: [
          {
            alias: "errors",
            calculation: "count",
            aggregates: [
              { value: 2, count: 2, groups: [{ key: "$metadata.service", value: "w" }] },
            ],
          },
        ],
      })
    }
    const stats = await runT(route, (t) => t.fleetStats({ from, to }))
    expect(stats.get("w")).toEqual({ requests: 10, errors: 2, p99Ms: 900 })
    for (const b of bodies)
      for (const c of b.parameters.calculations ?? []) expect(c.alias).toBeTruthy()
  })
})

describe("errorGroups times", () => {
  it("marks timesKnown=false when the min/max query fails", async () => {
    const groups = (await loadFixture("telemetry-error-groups.synthetic")).body
    const route: FixtureRoute = (raw: string) => {
      const q = JSON.parse(raw) as TelemetryQuery
      if (q.queryId === "kvwn-error-groups") return { body: groups }
      if (q.queryId === "kvwn-error-times")
        return { status: 500, body: { success: false, errors: [{ code: 1, message: "no" }] } }
      return ok({ events: { events: [] } })
    }
    const out = await runT(route, (t) => t.errorGroups({ worker: "demo-shop", from, to }))
    expect(out.length).toBeGreaterThan(0)
    expect(out.every((g) => g.timesKnown === false)).toBe(true)
  })
})

describe("events pagination does not lose invocations", () => {
  const mk = (id: string, ts: number) => ({
    dataset: "cloudflare-workers",
    timestamp: ts,
    $metadata: { id, requestId: id, service: "w", type: "cf-worker-event" },
    $workers: {
      scriptName: "w",
      eventType: "fetch",
      requestId: id,
      outcome: "ok",
      wallTimeMs: 1,
      cpuTimeMs: 1,
      event: { request: { url: "https://x/", method: "GET" } },
    },
  })
  it("hands back a time cursor for a partially consumed page and the next call continues after it", async () => {
    const bodies: Array<TelemetryQuery> = []
    const route: FixtureRoute = (raw) => {
      const q = JSON.parse(raw) as TelemetryQuery
      bodies.push(q)
      if (q.queryId === "kvwn-events") {
        const to = q.timeframe.to
        const all = [mk("1", 3000), mk("2", 2000), mk("3", 1000)].filter((r) => r.timestamp <= to)
        return ok({ events: { events: all, cursor: undefined } })
      }
      return ok({ events: { events: [] } })
    }
    const first = await runT(route, (t) => t.events({ worker: "w", from: 0, to: 5000, limit: 2 }))
    expect(first.invocations.map((i) => i.requestId)).toEqual(["1", "2"])
    expect(first.nextCursor).toBeDefined()
    expect(first.nextCursor).not.toBe(bodies[0]?.offset)
    const second = await runT(route, (t) =>
      t.events({ worker: "w", from: 0, to: 5000, limit: 2, cursor: first.nextCursor }),
    )
    expect(second.invocations.map((i) => i.requestId)).toEqual(["3"])
    expect(second.nextCursor).toBeUndefined()
    const secondQuery = bodies[bodies.length - 1]!
    expect(secondQuery.offset).toBeUndefined()
    expect(secondQuery.timeframe.to).toBeLessThan(2000)
  })
  it("never returns the input cursor as the next cursor", async () => {
    const route: FixtureRoute = (raw) => {
      const q = JSON.parse(raw) as TelemetryQuery
      if (q.queryId === "kvwn-events") {
        if (q.offset === undefined)
          return ok({ events: { events: [mk("1", 3), mk("2", 2)], cursor: "c1" } })
        return ok({ events: { events: [mk("3", 1), mk("4", 1), mk("5", 1)], cursor: "c2" } })
      }
      return ok({ events: { events: [] } })
    }
    const page = await runT(route, (t) =>
      t.events({ worker: "w", from: 0, to: 10, limit: 2, cursor: "c1" }),
    )
    expect(page.invocations.map((i) => i.requestId)).toEqual(["3", "4"])
    expect(page.nextCursor).toBeDefined()
    expect(page.nextCursor).not.toBe("c1")
  })
})

describe("registry robustness", () => {
  const platform = Layer.mergeAll(NodeFileSystem.layer, NodePath.layer)
  it("resyncs when ~/.kvwn/registry.json is corrupt instead of dying", async () => {
    const home = mkdtempSync(join(tmpdir(), "kvwn-home-"))
    const dev = mkdtempSync(join(tmpdir(), "kvwn-dev-"))
    mkdirSync(join(home, ".kvwn"), { recursive: true })
    writeFileSync(join(home, ".kvwn", "registry.json"), "{not json")
    const layer = layerRegistry({
      devRoot: dev,
      workRoot: join(dev, "work"),
      apps: Effect.succeed([]),
    }).pipe(Layer.provideMerge(layerKvwnConfigStore(home)), Layer.provideMerge(platform))
    const entries = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* (yield* Registry).entries
      }).pipe(Effect.provide(layer)),
    )
    expect(entries).toEqual([])
  })
})

describe("bundle safety and version mismatch", () => {
  it("keeps snippet paths inside source/", () => {
    expect(snippetRelativePath("src/../../etc/passwd", 1)).toBe("source/etc/passwd.1.txt")
    expect(snippetRelativePath("/abs/x.ts", 2)).toBe("source/abs/x.ts.2.txt")
    expect(snippetRelativePath("a/../../b.ts", 3)).toBe("source/b.ts.3.txt")
  })

  it("flags invocations that ran on a version other than the current deployment", () => {
    const inv = (v: string): Invocation => ({
      requestId: v,
      timestamp: "2026-09-09T13:40:00.000Z",
      worker: "w",
      versionId: v,
      trigger: { type: "fetch", path: "/x" },
      outcome: "exception",
      logs: [],
      exceptions: [],
      source: "observability",
    })
    const model: BundleModel = {
      worker: "w",
      window: { from: "2026-09-09T13:00:00.000Z", to: "2026-09-09T14:00:00.000Z" },
      filters: {},
      settings: undefined,
      deployments: [
        {
          id: "d1",
          source: "wrangler",
          strategy: "percentage",
          authorEmail: undefined,
          triggeredBy: undefined,
          createdOn: "2026-09-09T12:00:00.000Z",
          versions: [{ versionId: "vNEW", percentage: 100 }],
        },
      ],
      versions: [],
      errorGroups: [],
      invocations: [inv("vOLD"), inv("vOLD"), inv("vNEW")],
      repo: undefined,
      sourcemaps: "none",
    }
    const checks = suggestChecks(model)
    expect(checks.some((c) => c.includes("vOLD") && c.includes("2 "))).toBe(true)
  })

  it("skips deploy correlation when error times are approximate", () => {
    const model: BundleModel = {
      worker: "w",
      window: { from: "2026-09-09T13:00:00.000Z", to: "2026-09-09T14:00:00.000Z" },
      filters: {},
      settings: undefined,
      deployments: [
        {
          id: "d1",
          source: "wrangler",
          strategy: "percentage",
          authorEmail: undefined,
          triggeredBy: undefined,
          createdOn: "2026-09-09T13:30:00.000Z",
          versions: [{ versionId: "v2", percentage: 100 }],
        },
      ],
      versions: [],
      errorGroups: [
        {
          message: "boom",
          count: 3,
          firstSeen: "2026-09-09T13:31:00.000Z",
          lastSeen: "2026-09-09T13:59:00.000Z",
          sampleRequestIds: [],
          timesKnown: false,
        },
      ],
      invocations: [],
      repo: undefined,
      sourcemaps: "none",
    }
    expect(suggestChecks(model).some((c) => c.includes("boom"))).toBe(false)
  })
})
