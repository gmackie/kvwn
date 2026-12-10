import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { NodeHttpServer } from "@effect/platform-node"
import {
  type Api,
  Bundle,
  type BundleParams,
  BundleWriteError,
  CloudflareApiError,
  D1,
  type EventsParams,
  type Invocation,
  layerWorkers,
  type QueueSummary,
  Queues,
  SourceResolver,
  Tail,
  Telemetry,
  type TelemetryShape,
} from "@kvwn/core"
import { Effect, Layer, Stream } from "effect"
import { HttpRouter } from "effect/http"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { fixtureLayer, loadFixture } from "../../core/test/helpers.ts"
import { appLayer } from "../src/server/app.ts"

const distDir = mkdtempSync(join(tmpdir(), "kvwn-web-"))
mkdirSync(join(distDir, "assets"))
writeFileSync(join(distDir, "index.html"), "<!doctype html><title>kvwn</title><div id=root></div>")
writeFileSync(join(distDir, "assets", "app.js"), "console.log('hi')")

// ── Stubs ───────────────────────────────────────────────────────────
const tailStub = Layer.succeed(Tail, { open: () => Stream.empty })

const queue = (id: string, name: string, consumers: ReadonlyArray<string>): QueueSummary => ({
  id,
  name,
  createdOn: undefined,
  modifiedOn: undefined,
  producerCount: 1,
  producers: ["api-edge"],
  consumers: consumers.map((script) => ({
    consumerId: `c-${script}`,
    script,
    type: "worker",
    batchSize: 10,
    maxRetries: 3,
    maxConcurrency: 2,
    maxWaitTimeMs: 1000,
    retryDelay: 0,
  })),
  deliveryDelay: 0,
  retentionPeriod: 345600,
})

/** Three queues: busy and healthy, an orphaned DLQ holding messages, and one with no metrics. */
const queuesStub = Layer.succeed(Queues, {
  list: Effect.succeed([
    queue("q-busy", "ingest", ["worker-a"]),
    queue("q-dlq", "ingest-dlq", []),
    queue("q-dark", "dark", ["worker-b"]),
  ]),
  stats: () =>
    Effect.succeed(
      new Map([
        [
          "q-busy",
          {
            queueId: "q-busy",
            writes: 100,
            reads: 100,
            deletes: 100,
            bytes: 1,
            lagMs: 800,
            retries: 0,
            dlq: 0,
            backlogMessages: 5,
            backlogBytes: 50,
          },
        ],
      ]),
    ),
  metrics: (id: string) =>
    id === "q-dark"
      ? Effect.fail(
          new CloudflareApiError({
            status: 500,
            message: "boom",
            endpoint: "/queues/q-dark/metrics",
          }),
        )
      : Effect.succeed({
          count: id === "q-dlq" ? 14 : 0,
          bytes: id === "q-dlq" ? 1400 : 0,
          oldestMessageMs: id === "q-dlq" ? Date.now() - 60_000 : undefined,
        }),
} as unknown as Queues["Service"])

/** Two databases: one scanning far more rows than it returns, one healthy. */
const d1Stub = (statsFail = false) =>
  Layer.succeed(D1, {
    list: Effect.succeed([
      {
        id: "db-scan",
        name: "scanner",
        version: "production",
        createdAt: "2026-06-01T00:00:00Z",
        numTables: 3,
        fileSize: 4096,
      },
      {
        id: "db-ok",
        name: "fine",
        version: "production",
        createdAt: undefined,
        numTables: 1,
        fileSize: 1024,
      },
    ]),
    stats: () =>
      statsFail
        ? Effect.fail(
            new CloudflareApiError({
              status: 403,
              message: "Authentication error",
              endpoint: "/graphql",
              code: 10000,
            }),
          )
        : Effect.succeed(
            new Map([
              [
                "db-scan",
                {
                  databaseId: "db-scan",
                  readQueries: 100,
                  writeQueries: 0,
                  rowsRead: 1_000_000,
                  rowsWritten: 0,
                  p90Ms: 2,
                  sizeBytes: 8192,
                },
              ],
              [
                "db-ok",
                {
                  databaseId: "db-ok",
                  readQueries: 100,
                  writeQueries: 10,
                  rowsRead: 150,
                  rowsWritten: 10,
                  p90Ms: 0.5,
                  sizeBytes: 2048,
                },
              ],
            ]),
          ),
  } as unknown as D1["Service"])

const resourcesStub = (statsFail = false) => Layer.mergeAll(queuesStub, d1Stub(statsFail))

const authError = (endpoint: string) =>
  new CloudflareApiError({ status: 403, code: 10000, message: "Authentication error", endpoint })

const invocation = (over: Partial<Invocation> & { requestId: string }): Invocation => ({
  timestamp: "2026-09-09T11:00:00.000Z",
  worker: "demo-shop",
  trigger: { type: "fetch", method: "GET", url: "https://worker.example.com/api/a", path: "/api/a" },
  outcome: "ok",
  status: 200,
  logs: [],
  exceptions: [],
  source: "observability",
  ...over,
})

const failing = invocation({
  requestId: "req-boom",
  outcome: "exception",
  status: 500,
  logs: [{ level: "log", timestamp: "2026-09-09T11:00:00.000Z", message: ["hello", { a: 1 }] }],
  exceptions: [
    {
      name: "TypeError",
      message: "x is not a function",
      stack: "TypeError: x is not a function\n    at handler (worker.js:10:5)",
      frames: [
        {
          raw: "at handler (worker.js:10:5)",
          fn: "handler",
          file: "worker.js",
          line: 10,
          column: 5,
          resolved: false,
        },
      ],
    },
  ],
})

interface Recorded {
  events: Array<EventsParams>
  errorGroups: Array<{ worker: string; from: number; to: number; top?: number | undefined }>
  fleetStats: Array<{ from: number; to: number }>
  bundles: Array<BundleParams>
  resolved: Array<{ worker: string; frames: number }>
}

const record = (): Recorded => ({
  events: [],
  errorGroups: [],
  fleetStats: [],
  bundles: [],
  resolved: [],
})

const telemetryStub = (rec: Recorded, over: Partial<TelemetryShape> = {}) =>
  Layer.succeed(Telemetry, {
    events: (params) => {
      rec.events.push(params)
      return Effect.succeed({
        invocations: [failing, invocation({ requestId: "req-ok" })],
        nextCursor: "cursor-2",
        warnings: ["hydration query failed; 1 invocation has no summary row"],
      })
    },
    errorGroups: (params) => {
      rec.errorGroups.push(params)
      return Effect.succeed([
        {
          message: "TypeError: x is not a function",
          count: 7,
          firstSeen: "2026-09-09T10:40:00.000Z",
          lastSeen: "2026-09-09T11:00:00.000Z",
          sampleRequestIds: ["req-boom"],
          sample: failing,
          timesKnown: false,
        },
      ])
    },
    fleetStats: (params) => {
      rec.fleetStats.push(params)
      return Effect.succeed(
        new Map([
          ["example-store-web", { requests: 200, errors: 10, p99Ms: 120 }],
          ["not-in-list", { requests: 1, errors: 0 }],
        ]),
      )
    },
    ...over,
  })

const bundleStub = (rec: Recorded) =>
  Layer.succeed(Bundle, {
    build: (params) => {
      rec.bundles.push(params)
      return Effect.succeed({
        dir: "/tmp/kvwn/bundles/demo-shop-2026",
        readmePath: "/tmp/kvwn/bundles/demo-shop-2026/README.md",
        stats: {
          invocations: 12,
          errorGroups: 2,
          resolvedFrames: 3,
          unresolvedFrames: 1,
          snippets: 2,
        },
        checks: ["A deploy landed inside the window."],
      })
    },
  })

/** Resolves every frame that has a file, attaching a snippet. */
const resolverStub = (rec: Recorded) =>
  Layer.succeed(SourceResolver, {
    index: () => Effect.die("not used"),
    resolve: (worker, frames) => {
      rec.resolved.push({ worker, frames: frames.length })
      return Effect.succeed({
        frames: frames.map((f) =>
          f.file
            ? {
                ...f,
                file: "src/handler.ts",
                line: 42,
                column: 3,
                resolved: true,
                localFile: "/repo/src/handler.ts",
                snippet: {
                  startLine: 41,
                  targetLine: 42,
                  lines: ["const a = 1", "x()", "return a"],
                  render: () => "",
                },
              }
            : f,
        ),
        source: "deployed" as const,
        localPath: "/repo",
        repo: undefined,
      })
    },
  })

/** The recorded settings fixture with Workers Logs switched on. */
const observabilityOnSettings = async () => {
  const settings = await loadFixture("settings")
  return {
    body: {
      ...(settings.body as object),
      result: {
        ...(settings.body as { result: object }).result,
        observability: { enabled: true, head_sampling_rate: 1 },
      },
    },
  }
}

const makeApp = async (rec: Recorded, telemetry: Layer.Layer<Telemetry> = telemetryStub(rec)) => {
  const settings = await loadFixture("settings")
  const observabilityOn = await observabilityOnSettings()
  const workers = layerWorkers.pipe(
    Layer.provide(
      fixtureLayer({
        "GET /workers/scripts": await loadFixture("scripts"),
        "GET /workers/scripts/example-store-web/settings": settings,
        "GET /workers/scripts/example-store-web/deployments": await loadFixture("deployments"),
        "GET /workers/scripts/example-store-web/versions": await loadFixture("versions"),
        "GET /workers/scripts/demo-shop/settings": observabilityOn,
        "GET /workers/scripts/nope/settings": {
          status: 404,
          body: {
            success: false,
            errors: [{ code: 10007, message: "workers.api.error.script_not_found" }],
          },
        },
      }),
    ),
  )
  const app = appLayer({ distDir }).pipe(
    Layer.provide(
      Layer.mergeAll(
        workers,
        telemetry,
        bundleStub(rec),
        resolverStub(rec),
        tailStub,
        resourcesStub(),
      ),
    ),
    Layer.provide(NodeHttpServer.layerHttpServices),
  )
  return HttpRouter.toWebHandler(app, { disableLogger: true })
}

// ── Default app (telemetry works) ───────────────────────────────────

const rec = record()
let handler: (req: Request) => Promise<Response>
const disposers: Array<() => Promise<void>> = []

beforeAll(async () => {
  const web = await makeApp(rec)
  handler = web.handler
  disposers.push(web.dispose)
})

afterAll(async () => {
  for (const d of disposers) await d()
})

const get = (path: string) => handler(new Request(`http://localhost${path}`))
const post = (path: string, body: unknown) =>
  handler(
    new Request(`http://localhost${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  )

const json = async <T = Record<string, unknown>>(res: Response) => (await res.json()) as T

describe("GET /api/workers", () => {
  it("returns fleet rows with last-hour telemetry stats", async () => {
    rec.fleetStats.length = 0
    const before = Date.now()
    const res = await get("/api/workers")
    expect(res.status).toBe(200)
    expect(res.headers.get("content-type")).toContain("application/json")
    expect(res.headers.get("x-kvwn-telemetry")).toBeNull()
    const rows = await json<Array<Record<string, unknown>>>(res)
    expect(rows.length).toBe(6)
    const first = rows.find((r) => r.name === "example-store-web")!
    expect(first).toMatchObject({
      name: "example-store-web",
      compatibilityDate: "2026-02-24",
      handlers: ["fetch"],
      hasAssets: true,
      requests1h: 200,
      errors1h: 10,
      errorRate: 0.05,
    })
    expect(typeof first.modifiedOn).toBe("string")
    const quiet = rows.find((r) => r.name !== "example-store-web")!
    expect(quiet.requests1h).toBeUndefined()
    // window: the last hour
    const window = rec.fleetStats[0]!
    expect(window.to - window.from).toBe(3_600_000)
    expect(window.to).toBeGreaterThanOrEqual(before)
  })

  it("degrades to rows without stats and a header when telemetry auth fails", async () => {
    const r = record()
    const web = await makeApp(
      r,
      telemetryStub(r, { fleetStats: () => Effect.fail(authError("/telemetry/query")) }),
    )
    disposers.push(web.dispose)
    const res = await web.handler(new Request("http://localhost/api/workers"))
    expect(res.status).toBe(200)
    expect(res.headers.get("x-kvwn-telemetry")).toBe("unavailable")
    const rows = await json<Array<Record<string, unknown>>>(res)
    expect(rows.length).toBe(6)
    expect(rows.every((row) => row.requests1h === undefined)).toBe(true)
  })
})

describe("GET /api/workers/:name", () => {
  it("returns settings, deployments and versions", async () => {
    const res = await get("/api/workers/example-store-web")
    expect(res.status).toBe(200)
    const body = await json<{
      name: string
      settings: {
        bindings: Array<{ name: string; type: string }>
        observability: { enabled: boolean }
      }
      deployments: Array<{ id: string; versions: Array<{ versionId: string; percentage: number }> }>
      versions: Array<{ id: string; number: number }>
    }>(res)
    expect(body.name).toBe("example-store-web")
    expect(body.settings.observability.enabled).toBe(false)
    const secret = body.settings.bindings.find((b) => b.name === "PAYMENTS_API_TOKEN")
    expect(secret).toEqual({ name: "PAYMENTS_API_TOKEN", type: "secret_text" })
    expect(body.deployments.length).toBeGreaterThan(0)
    expect(body.deployments[0]!.versions[0]!.percentage).toBe(100)
    expect(body.versions.length).toBeGreaterThan(0)
  })

  it("maps an unknown worker to 404 with a tagged error body", async () => {
    const res = await get("/api/workers/nope")
    expect(res.status).toBe(404)
    const body = await json<{ _tag: string; name: string }>(res)
    expect(body._tag).toBe("WorkerNotFoundError")
    expect(body.name).toBe("nope")
  })
})

describe("GET /api/workers/:name/invocations", () => {
  it("translates the query string into Telemetry.events params", async () => {
    rec.events.length = 0
    rec.resolved.length = 0
    const now = Date.now()
    const res = await get(
      "/api/workers/demo-shop/invocations?since=15m&status=5xx&path=/api/*&search=checkout&requestId=abc&limit=10&cursor=c1",
    )
    expect(res.status).toBe(200)
    const body = await json<{
      invocations: Array<Api.Invocation>
      nextCursor?: string
      warnings?: Array<string>
    }>(res)
    expect(body.invocations.map((i) => i.requestId)).toEqual(["req-boom", "req-ok"])
    expect(body.nextCursor).toBe("cursor-2")
    expect(body.warnings).toEqual(["hydration query failed; 1 invocation has no summary row"])
    const params = rec.events[0]!
    expect(params).toMatchObject({
      worker: "demo-shop",
      status: "5xx",
      path: "/api/*",
      search: "checkout",
      requestId: "abc",
      limit: 10,
      cursor: "c1",
    })
    expect(params.to - params.from).toBe(15 * 60_000)
    expect(Math.abs(params.to - now)).toBeLessThan(5_000)
    // exception frames go through the SourceResolver once per page
    expect(rec.resolved).toEqual([{ worker: "demo-shop", frames: 1 }])
    const frame = body.invocations[0]!.exceptions[0]!.frames[0]!
    expect(frame.resolved).toBe(true)
    expect(frame.file).toBe("src/handler.ts")
    expect(frame.line).toBe(42)
    expect(frame.localFile).toBe("/repo/src/handler.ts")
    expect(frame.snippet).toEqual({
      startLine: 41,
      targetLine: 42,
      lines: ["const a = 1", "x()", "return a"],
    })
  })

  it("passes a numeric status through and 'any' as no filter", async () => {
    rec.events.length = 0
    expect((await get("/api/workers/demo-shop/invocations?status=404")).status).toBe(200)
    expect(rec.events[0]!.status).toBe(404)
    rec.events.length = 0
    expect((await get("/api/workers/demo-shop/invocations?status=any")).status).toBe(200)
    expect(rec.events[0]!.status).toBeUndefined()
  })

  it("answers 409 with the wrangler hint when observability is disabled", async () => {
    const res = await get("/api/workers/example-store-web/invocations?since=1h")
    expect(res.status).toBe(409)
    const body = await json<{ _tag: string; worker: string; hint: string }>(res)
    expect(body._tag).toBe("ObservabilityDisabledError")
    expect(body.worker).toBe("example-store-web")
    expect(body.hint).toContain("[observability]")
    expect(body.hint).toContain("enabled = true")
  })

  it("answers 502 with authRequired when the telemetry credential lacks the scope", async () => {
    const r = record()
    const web = await makeApp(
      r,
      telemetryStub(r, { events: () => Effect.fail(authError("/telemetry/query")) }),
    )
    disposers.push(web.dispose)
    const res = await web.handler(new Request("http://localhost/api/workers/demo-shop/invocations"))
    expect(res.status).toBe(502)
    const body = await json<{ _tag: string; authRequired?: boolean; status: number }>(res)
    expect(body._tag).toBe("UpstreamError")
    expect(body.authRequired).toBe(true)
    expect(body.status).toBe(403)
  })

  it("answers 400 for an unparseable window", async () => {
    const res = await get("/api/workers/demo-shop/invocations?since=yesterday")
    expect(res.status).toBe(400)
    const body = await json<{ _tag: string; input: string }>(res)
    expect(body._tag).toBe("InvalidQueryError")
    expect(body.input).toBe("yesterday")
  })

  it("answers 404 for an unknown worker", async () => {
    const res = await get("/api/workers/nope/invocations")
    expect(res.status).toBe(404)
    expect((await json(res))._tag).toBe("WorkerNotFoundError")
  })
})

describe("GET /api/workers/:name/errors", () => {
  it("returns error groups with resolved sample frames", async () => {
    rec.errorGroups.length = 0
    rec.resolved.length = 0
    const res = await get("/api/workers/demo-shop/errors?since=2h&top=3")
    expect(res.status).toBe(200)
    const groups = await json<Array<{ message: string; count: number; sample?: Invocation }>>(res)
    expect(groups.length).toBe(1)
    expect(groups[0]).toMatchObject({
      message: "TypeError: x is not a function",
      count: 7,
      timesKnown: false,
    })
    expect(groups[0]!.sample!.exceptions[0]!.frames[0]!.resolved).toBe(true)
    const params = rec.errorGroups[0]!
    expect(params.worker).toBe("demo-shop")
    expect(params.top).toBe(3)
    expect(params.to - params.from).toBe(2 * 3_600_000)
    expect(rec.resolved).toEqual([{ worker: "demo-shop", frames: 1 }])
  })

  it("answers 409 when observability is disabled", async () => {
    const res = await get("/api/workers/example-store-web/errors")
    expect(res.status).toBe(409)
  })
})

describe("POST /api/workers/:name/bundle", () => {
  it("builds a bundle from the posted filters", async () => {
    rec.bundles.length = 0
    const res = await post("/api/workers/demo-shop/bundle", {
      since: "2h",
      status: "error",
      path: "/api/checkout",
      limit: 20,
      top: 5,
    })
    expect(res.status).toBe(200)
    const body = await json<{
      dir: string
      readmePath: string
      stats: { invocations: number }
      checks: Array<string>
    }>(res)
    expect(body.dir).toBe("/tmp/kvwn/bundles/demo-shop-2026")
    expect(body.readmePath.endsWith("README.md")).toBe(true)
    expect(body.stats.invocations).toBe(12)
    expect(body.checks.length).toBe(1)
    const params = rec.bundles[0]!
    expect(params).toMatchObject({
      worker: "demo-shop",
      status: "error",
      path: "/api/checkout",
      limit: 20,
      topErrors: 5,
    })
    expect(params.to - params.from).toBe(2 * 3_600_000)
  })

  it("accepts an empty body and defaults the window to the last hour", async () => {
    rec.bundles.length = 0
    const res = await post("/api/workers/demo-shop/bundle", {})
    expect(res.status).toBe(200)
    const params = rec.bundles[0]!
    expect(params.to - params.from).toBe(3_600_000)
    expect(params.status).toBeUndefined()
  })

  it("answers 409 when observability is disabled", async () => {
    const res = await post("/api/workers/example-store-web/bundle", {})
    expect(res.status).toBe(409)
  })

  it("answers 500 with the path when the bundle cannot be written", async () => {
    const r = record()
    const web = await makeApp(r)
    disposers.push(web.dispose)
    const failing = appLayer({ distDir }).pipe(
      Layer.provide(
        Layer.mergeAll(
          layerWorkers.pipe(
            Layer.provide(
              fixtureLayer({
                "GET /workers/scripts/demo-shop/settings": await observabilityOnSettings(),
              }),
            ),
          ),
          telemetryStub(r),
          Layer.succeed(Bundle, {
            build: () =>
              Effect.fail(new BundleWriteError({ path: "/nope/bundle", message: "EACCES" })),
          }),
          resolverStub(r),
          tailStub,
          resourcesStub(),
        ),
      ),
      Layer.provide(NodeHttpServer.layerHttpServices),
    )
    const w = HttpRouter.toWebHandler(failing, { disableLogger: true })
    disposers.push(w.dispose)
    const res = await w.handler(
      new Request("http://localhost/api/workers/demo-shop/bundle", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      }),
    )
    expect(res.status).toBe(500)
    const body = await json<{ _tag: string; path: string }>(res)
    expect(body._tag).toBe("BundleWriteFailedError")
    expect(body.path).toBe("/nope/bundle")
  })
})

describe("GET /api/queues", () => {
  it("returns every queue with the monitor's severity, worst signals intact", async () => {
    const res = await get("/api/queues")
    expect(res.status).toBe(200)
    const body = await json<Api.QueueList>(res)
    expect(body.stats).toBe("ok")
    expect(body.windowMs).toBe(3_600_000)
    const byName = Object.fromEntries(body.rows.map((r) => [r.name, r]))
    // An orphaned DLQ holding messages is the worst case the monitor knows.
    expect(byName["ingest-dlq"]?.severity).toBe("bad")
    expect(byName["ingest-dlq"]?.reason).toContain("no consumer")
    expect(byName["ingest-dlq"]?.backlog).toBe(14)
    expect(byName["ingest-dlq"]?.oldestMessageAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)
    expect(byName["ingest-dlq"]?.consumers).toEqual([])
  })

  it("prefers the exact backlog over the sampled one", async () => {
    const body = await json<Api.QueueList>(await get("/api/queues"))
    const busy = body.rows.find((r) => r.name === "ingest")
    expect(busy?.backlog).toBe(0)
    expect(busy?.lagMs).toBe(800)
    expect(busy?.severity).toBe("ok")
  })

  it("keeps a queue whose exact backlog failed, as unknown rather than dropping it", async () => {
    const body = await json<Api.QueueList>(await get("/api/queues"))
    const dark = body.rows.find((r) => r.name === "dark")
    expect(dark).toBeDefined()
    expect(dark?.backlog).toBeUndefined()
    expect(dark?.severity).toBe("unknown")
  })
})

describe("GET /api/d1", () => {
  it("ranks a database by rows read per query, with the monitor's reason", async () => {
    const body = await json<Api.D1List>(await get("/api/d1"))
    expect(body.stats).toBe("ok")
    const scan = body.rows.find((r) => r.name === "scanner")
    expect(scan?.rowsPerQuery).toBe(10_000)
    expect(scan?.severity).toBe("bad")
    expect(scan?.reason).toContain("missing index")
    expect(scan?.sizeBytes).toBe(8192)
    expect(body.rows.find((r) => r.name === "fine")?.severity).toBe("ok")
  })

  it("still lists databases when the statistics need a scope the credential lacks", async () => {
    const app = appLayer({ distDir }).pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(Telemetry, {} as TelemetryShape),
          bundleStub(record()),
          resolverStub(record()),
          tailStub,
          resourcesStub(true),
          layerWorkers.pipe(Layer.provide(fixtureLayer({}))),
        ),
      ),
      Layer.provide(NodeHttpServer.layerHttpServices),
    )
    const w = HttpRouter.toWebHandler(app, { disableLogger: true })
    disposers.push(w.dispose)
    const body = await json<Api.D1List>(await w.handler(new Request("http://localhost/api/d1")))
    expect(body.stats).toBe("unavailable")
    expect(body.rows.map((r) => r.name)).toEqual(["scanner", "fine"])
    expect(body.rows.every((r) => r.severity === "unknown")).toBe(true)
    // Size still comes from the account API when the analytics cannot be read.
    expect(body.rows[0]?.sizeBytes).toBe(4096)
  })
})

describe("static SPA", () => {
  it("serves index.html at /", async () => {
    const res = await get("/")
    expect(res.status).toBe(200)
    expect(res.headers.get("content-type")).toContain("text/html")
    expect(await res.text()).toContain("<title>kvwn</title>")
  })

  it("serves built assets", async () => {
    const res = await get("/assets/app.js")
    expect(res.status).toBe(200)
    expect(res.headers.get("content-type")).toContain("javascript")
    expect(await res.text()).toBe("console.log('hi')")
  })

  it("falls back to index.html for client-side routes", async () => {
    const res = await get("/workers/example-store-web")
    expect(res.status).toBe(200)
    expect(await res.text()).toContain("<title>kvwn</title>")
  })

  it("does not fall back for unknown /api paths", async () => {
    const res = await get("/api/nothing-here")
    expect(res.status).toBe(404)
  })

  it("never serves a file outside dist for traversal-shaped paths", async () => {
    writeFileSync(join(distDir, "..", "kvwn-secret.txt"), "top secret")
    for (const path of [
      "/../kvwn-secret.txt",
      "/%2e%2e/kvwn-secret.txt",
      "/..%2fkvwn-secret.txt",
      "//kvwn-secret.txt",
      "/assets/../../kvwn-secret.txt",
      "/%zz",
      "/assets/%",
    ]) {
      const res = await get(path)
      expect([200, 404], path).toContain(res.status)
      const text = await res.text()
      expect(text, path).not.toContain("top secret")
      if (res.status === 200) expect(text, path).toContain("<title>kvwn</title>")
    }
  })
})
