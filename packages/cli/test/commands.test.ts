import type { Deployment, ErrorGroup, Invocation, Version, WorkerSummary } from "@kvwn/core"
import { describe, expect, it } from "vitest"
import { renderDeploys } from "../src/commands/deploys.ts"
import { renderErrors } from "../src/commands/errors.ts"
import {
  followUsageError,
  matchesLogFilters,
  parseStatusFlag,
  renderLogs,
  renderTailEvent,
} from "../src/commands/logs.ts"
import { renderWorkersTable } from "../src/commands/workers.ts"

const now = new Date("2026-09-09T12:00:00Z")

const inv = (over: Partial<Invocation>): Invocation => ({
  requestId: "a1f3c9e2d4b5a6c7",
  timestamp: "2026-09-09T11:25:00.000Z",
  worker: "demo-shop",
  trigger: { type: "fetch", method: "GET", url: "https://x/api/orders", path: "/api/orders" },
  outcome: "ok",
  status: 200,
  durationMs: 12,
  logs: [],
  exceptions: [],
  source: "observability",
  ...over,
})

describe("renderLogs", () => {
  it("prints one header line per invocation with indented logs and exceptions", () => {
    const out = renderLogs([
      inv({
        logs: [
          { level: "info", timestamp: "2026-09-09T11:25:00.003Z", message: ["order", { id: 1 }] },
        ],
      }),
      inv({
        requestId: "b2e4d0f3a5c6b7d8",
        timestamp: "2026-09-09T11:23:20.000Z",
        trigger: { type: "fetch", method: "POST", path: "/api/checkout" },
        outcome: "exception",
        status: 500,
        durationMs: 31,
        exceptions: [
          {
            name: "TypeError",
            message: "boom",
            stack: "TypeError: boom\n    at f (worker.js:1:2)",
            frames: [{ raw: "at f (worker.js:1:2)", fn: "f", file: "worker.js", resolved: false }],
          },
        ],
      }),
      inv({
        requestId: "c3",
        timestamp: "2026-09-09T11:20:00.000Z",
        trigger: { type: "scheduled", cron: "*/5 * * * *" },
        status: undefined,
        durationMs: undefined,
      }),
    ])
    const lines = out.split("\n")
    expect(lines[0]).toMatch(/^11:25:00\s+ok\s+200\s+GET \/api\/orders\s+12ms\s+\[1 log\]$/)
    expect(lines[1]).toBe('    info  order {"id":1}')
    expect(lines[2]).toMatch(
      /^11:23:20\s+exception\s+500\s+POST \/api\/checkout\s+31ms\s+\[1 exception\]$/,
    )
    expect(lines[3]).toBe("    !!    TypeError: boom")
    expect(lines[4]).toBe("          at f (worker.js:1:2)")
    expect(lines[5]).toMatch(/^11:20:00\s+ok\s+-\s+cron \*\/5 \* \* \* \*\s+-\s*$/)
  })

  it("says so when there is nothing", () => {
    expect(renderLogs([])).toBe("no invocations in window")
  })
})

describe("parseStatusFlag", () => {
  it("accepts error or a numeric status", () => {
    expect(parseStatusFlag("error")).toBe("error")
    expect(parseStatusFlag("500")).toBe(500)
    expect(parseStatusFlag(undefined)).toBeUndefined()
    expect(() => parseStatusFlag("teapot")).toThrow(/status/)
  })
})

describe("renderErrors", () => {
  it("renders one card per group with count, times, and sample", () => {
    const groups: ReadonlyArray<ErrorGroup> = [
      {
        message: "TypeError: boom",
        count: 12,
        firstSeen: "2026-09-09T10:23:20.000Z",
        lastSeen: "2026-09-09T11:23:20.000Z",
        sampleRequestIds: ["b2e4d0f3a5c6b7d8"],
        timesKnown: true,
        sample: inv({
          requestId: "b2e4d0f3a5c6b7d8",
          trigger: { type: "fetch", method: "POST", path: "/api/checkout" },
          outcome: "exception",
          status: 500,
          exceptions: [
            {
              name: "TypeError",
              message: "boom",
              frames: [{ raw: "at f (worker.js:1:2)", resolved: false }],
            },
          ],
        }),
      },
      {
        message: "Error: timeout",
        count: 3,
        firstSeen: "2026-09-09T11:00:00.000Z",
        lastSeen: "2026-09-09T11:10:00.000Z",
        sampleRequestIds: [],
        timesKnown: false,
      },
    ]
    const out = renderErrors(groups, now)
    expect(out).toContain("12x  TypeError: boom")
    expect(out).toContain("first 1h ago")
    expect(out).toContain("last 36m ago")
    expect(out).toContain("sample b2e4d0f3a5c6b7d8  POST /api/checkout → 500 exception")
    expect(out).toContain("at f (worker.js:1:2)")
    expect(out).toContain("3x  Error: timeout")
    expect(out.split("\n\n").length).toBe(2)
  })

  it("says so when there are no errors", () => {
    expect(renderErrors([], now)).toBe("no errors in window")
  })
})

describe("renderDeploys", () => {
  it("joins deployments with version numbers in a table", () => {
    const deployments: ReadonlyArray<Deployment> = [
      {
        id: "a1101018-0000-4000-8000-000000000001",
        source: "wrangler",
        strategy: "percentage",
        authorEmail: "dev@example.com",
        triggeredBy: "upload",
        createdOn: "2026-09-09T11:00:00Z",
        versions: [
          { versionId: "a1101024-0000-4000-8000-000000000001", percentage: 90 },
          { versionId: "a1101006-0000-4000-8000-000000000001", percentage: 10 },
        ],
      },
    ]
    const versions: ReadonlyArray<Version> = [
      {
        id: "a1101024-0000-4000-8000-000000000001",
        number: 179,
        createdOn: "2026-09-09T11:00:00Z",
        source: "wrangler",
        authorEmail: "dev@example.com",
        hasPreview: false,
        triggeredBy: "upload",
        message: undefined,
        tag: undefined,
      },
    ]
    const out = renderDeploys(deployments, versions, now)
    const lines = out.split("\n")
    expect(lines[0]).toMatch(
      /^WHEN\s+DEPLOYMENT\s+VERSION#\s+VERSION_ID\s+ROLLOUT%\s+BY\s+TRIGGER$/,
    )
    expect(lines[1]).toMatch(
      /^1h ago\s+a1101018\s+179\s+a1101024-0000-4000-8000-000000000001\s+90\s+dev@example.com\s+upload$/,
    )
    expect(lines[2]).toMatch(/^\s+-\s+a1101006-0000-4000-8000-000000000001\s+10/)
  })
})

describe("renderWorkersTable with fleet stats", () => {
  const w = (name: string): WorkerSummary => ({
    name,
    createdOn: "2026-09-09T11:00:00Z",
    modifiedOn: "2026-09-09T11:00:00Z",
    compatibilityDate: "2026-01-01",
    compatibilityFlags: [],
    handlers: ["fetch"],
    hasAssets: false,
    lastDeployedFrom: "wrangler",
    logpush: false,
    tailConsumers: [],
  })

  it("adds REQ/ERR/ERR% columns from stats and dashes when missing", () => {
    const stats = new Map([["demo-shop", { requests: 1840, errors: 17, p99Ms: 412.5 }]])
    const out = renderWorkersTable([w("demo-shop"), w("kumo")], now, stats)
    const lines = out.split("\n")
    expect(lines[0]).toMatch(/REQ\(1h\)\s+ERR\(1h\)\s+ERR%/)
    expect(lines[1]).toMatch(/^demo-shop\s+.*\s1840\s+17\s+0\.9%/)
    expect(lines[2]).toMatch(/^kumo\s+.*\s-\s+-\s+-/)
  })

  it("renders dashes for every row when telemetry is unavailable", () => {
    const out = renderWorkersTable([w("demo-shop")], now, undefined)
    expect(out.split("\n")[1]).toMatch(/\s-\s+-\s+-\s*$/)
  })
})

describe("logs --follow", () => {
  it("rejects window/limit/request-id flags when following", () => {
    expect(followUsageError({ since: "1h" })?.message).toMatch(/--since.*--follow/)
    expect(followUsageError({ until: "now" })?.message).toMatch(/--until.*--follow/)
    expect(followUsageError({ limit: 10 })?.message).toMatch(/--limit.*--follow/)
    expect(followUsageError({ requestId: "abc" })?.message).toMatch(/--request-id.*--follow/)
    expect(followUsageError({})).toBeUndefined()
  })

  it("applies status, path and search filters client-side", () => {
    const ok = inv({})
    const err = inv({ outcome: "exception", status: undefined })
    const five = inv({ status: 503 })
    const logged = inv({
      logs: [{ level: "info", timestamp: "2026-09-09T11:25:00.003Z", message: ["Order Failed"] }],
    })
    expect(matchesLogFilters(ok, {})).toBe(true)
    expect(matchesLogFilters(ok, { status: "error" })).toBe(false)
    expect(matchesLogFilters(err, { status: "error" })).toBe(true)
    expect(matchesLogFilters(five, { status: "error" })).toBe(true)
    expect(matchesLogFilters(five, { status: 503 })).toBe(true)
    expect(matchesLogFilters(ok, { status: 503 })).toBe(false)
    expect(matchesLogFilters(ok, { path: "/api/orders" })).toBe(true)
    expect(matchesLogFilters(ok, { path: "/api/*" })).toBe(true)
    expect(matchesLogFilters(ok, { path: "/admin/*" })).toBe(false)
    expect(matchesLogFilters(logged, { search: "failed" })).toBe(true)
    expect(matchesLogFilters(ok, { search: "failed" })).toBe(false)
  })

  it("renders invocations like historical logs, markers for reconnects, NDJSON with --json", () => {
    const line = renderTailEvent({ _tag: "invocation", invocation: inv({}) }, false)
    expect(line).toMatch(/^11:25:00\s+ok\s+200\s+GET \/api\/orders\s+12ms$/)
    expect(
      renderTailEvent({ _tag: "reconnected", at: "2026-09-09T11:26:00Z", attempt: 2 }, false),
    ).toBe("--- reconnected (attempt 2)")
    expect(renderTailEvent({ _tag: "info", message: "tail overloaded" }, false)).toBe(
      "--- tail overloaded",
    )
    const json = renderTailEvent({ _tag: "invocation", invocation: inv({}) }, true)
    expect(json).not.toContain("\n")
    expect(JSON.parse(json!)).toMatchObject({ requestId: "a1f3c9e2d4b5a6c7", status: 200 })
  })
})
