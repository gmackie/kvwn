import type {
  D1Stat,
  D1Summary,
  FleetStat,
  QueueBacklog,
  QueueStat,
  QueueSummary,
  WorkerSummary,
} from "@kvwn/core"
import { describe, expect, it } from "vitest"
import { d1Rows, d1Severity, rowsPerQuery } from "../src/rows/d1.ts"
import { queueRows, queueSeverity } from "../src/rows/queues.ts"
import { bySeverity, filterByName, type Row } from "../src/rows/row.ts"
import { workerRows, workerSeverity } from "../src/rows/workers.ts"

const worker = (name: string): WorkerSummary => ({
  name,
  createdOn: "2026-01-01T00:00:00Z",
  modifiedOn: "2026-09-01T00:00:00Z",
  compatibilityDate: "2026-02-24",
  compatibilityFlags: [],
  handlers: ["fetch"],
  hasAssets: false,
  lastDeployedFrom: "wrangler",
  logpush: false,
  tailConsumers: [],
})

const queue = (id: string, name: string, consumers: number): QueueSummary => ({
  id,
  name,
  createdOn: undefined,
  modifiedOn: undefined,
  producerCount: 1,
  producers: ["api"],
  consumers: Array.from({ length: consumers }, () => ({
    consumerId: "c",
    script: "w",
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

const qstat = (over: Partial<QueueStat>): QueueStat => ({
  queueId: "q",
  writes: 0,
  reads: 0,
  deletes: 0,
  bytes: 0,
  lagMs: undefined,
  retries: undefined,
  dlq: 0,
  backlogMessages: undefined,
  backlogBytes: undefined,
  ...over,
})

const db = (id: string, name: string): D1Summary => ({
  id,
  name,
  version: "production",
  createdAt: undefined,
  numTables: 3,
  fileSize: 4096,
})

const dstat = (over: Partial<D1Stat>): D1Stat => ({
  databaseId: "d",
  readQueries: 0,
  writeQueries: 0,
  rowsRead: 0,
  rowsWritten: 0,
  p90Ms: undefined,
  sizeBytes: undefined,
  ...over,
})

describe("worker rows", () => {
  const stat = (requests: number, errors: number): FleetStat => ({ requests, errors, p99Ms: 184 })

  it("grades error rate on the same thresholds as the web UI", () => {
    expect(workerSeverity(0)).toBe("ok")
    expect(workerSeverity(0.02)).toBe("warn")
    expect(workerSeverity(0.06)).toBe("bad")
    expect(workerSeverity(undefined)).toBe("unknown")
  })

  it("builds a row per worker", () => {
    const rows = workerRows([worker("api-edge")], new Map([["api-edge", stat(12_400, 318)]]))
    expect(rows[0]?.cells).toEqual(["api-edge", "12k", "318", "2.6%", "184ms"])
    expect(rows[0]?.severity).toBe("warn")
    expect(rows[0]?.reason).toContain("318 of 12k requests failed")
  })

  it("is unknown, not healthy, when telemetry could not be read", () => {
    const rows = workerRows([worker("api-edge")], undefined)
    expect(rows[0]?.severity).toBe("unknown")
    expect(rows[0]?.cells[3]).toBe("-")
  })

  it("treats a worker with no traffic as having no rate rather than a zero one", () => {
    const rows = workerRows([worker("idle")], new Map([["idle", stat(0, 0)]]))
    expect(rows[0]?.cells[3]).toBe("-")
    expect(rows[0]?.severity).toBe("unknown")
  })
})

describe("queue rows", () => {
  const NOW = 1_800_000_000_000
  const exact = (count: number, oldestAgoMs?: number): QueueBacklog => ({
    count,
    bytes: count * 100,
    oldestMessageMs: oldestAgoMs === undefined ? undefined : NOW - oldestAgoMs,
  })

  it("flags a queue whose messages have no consumer to drain them", () => {
    const g = queueSeverity(
      queue("q1", "orphan", 0),
      qstat({ backlogMessages: 14 }),
      undefined,
      NOW,
    )
    expect(g.severity).toBe("bad")
    expect(g.reason).toContain("no consumer")
  })

  it("flags it from the exact backlog alone, when analytics has nothing for an idle queue", () => {
    const g = queueSeverity(queue("q1", "orphan-dlq", 0), undefined, exact(14, 60_000), NOW)
    expect(g.severity).toBe("bad")
    expect(g.reason).toContain("no consumer")
  })

  it("does not flag an empty queue merely for lacking a consumer", () => {
    const g = queueSeverity(queue("q1", "unused", 0), qstat({}), exact(0), NOW)
    expect(g.severity).toBe("ok")
  })

  it("calls an idle queue with an exact empty backlog healthy, not unknown", () => {
    // Analytics has no rows for a queue with no traffic in the window. The exact backlog does.
    const g = queueSeverity(queue("q1", "idle", 1), undefined, exact(0), NOW)
    expect(g.severity).toBe("ok")
  })

  it("is unknown only when there is neither a sampled nor an exact figure", () => {
    expect(queueSeverity(queue("q1", "idle", 1), undefined, undefined, NOW).severity).toBe(
      "unknown",
    )
  })

  it("treats dead-lettered messages as the loudest signal after that", () => {
    const g = queueSeverity(queue("q1", "retry", 1), qstat({ dlq: 6 }), exact(0), NOW)
    expect(g.severity).toBe("bad")
    expect(g.reason).toContain("dead-lettered")
  })

  it("warns on delivery lag and on depth", () => {
    expect(
      queueSeverity(queue("q", "n", 1), qstat({ lagMs: 557_350 }), exact(0), NOW).severity,
    ).toBe("warn")
    expect(queueSeverity(queue("q", "n", 1), qstat({}), exact(5_000), NOW).severity).toBe("warn")
  })

  it("warns when the oldest waiting message has been there a long time, however few there are", () => {
    const g = queueSeverity(queue("q", "stuck", 1), undefined, exact(1, 30 * 60_000), NOW)
    expect(g.severity).toBe("warn")
    expect(g.reason).toContain("oldest message waiting 30m")
  })

  it("does not warn about a message that only just arrived", () => {
    expect(queueSeverity(queue("q", "busy", 1), undefined, exact(3, 2_000), NOW).severity).toBe(
      "ok",
    )
  })

  it("prefers an exact backlog over the sampled one, which lags", () => {
    const rows = queueRows(
      [queue("q1", "ingest", 1)],
      new Map([["q1", qstat({ backlogMessages: 1, lagMs: 7_800 })]]),
      new Map([["q1", exact(0)]]),
      NOW,
    )
    expect(rows[0]?.cells[1]).toBe("0")
    expect(rows[0]?.cells[2]).toBe("7.8s")
    expect(rows[0]?.severity).toBe("ok")
  })
})

describe("d1 rows", () => {
  it("ranks on rows read per query, the signature of a missing index", () => {
    expect(rowsPerQuery(dstat({ readQueries: 100, rowsRead: 1000 }))).toBe(10)
    expect(rowsPerQuery(dstat({}))).toBeUndefined()
  })

  it("escalates a wide scan even when queries are fast", () => {
    const wide = d1Severity(dstat({ readQueries: 96_299, rowsRead: 304_264_835, p90Ms: 2.17 }))
    expect(wide.severity).toBe("bad")
    expect(wide.reason).toContain("missing index")
  })

  it("warns on a slow p90 with a healthy scan ratio", () => {
    expect(d1Severity(dstat({ readQueries: 100, rowsRead: 100, p90Ms: 80 })).severity).toBe("warn")
  })

  it("falls back to the listed file size when storage analytics has no row", () => {
    const rows = d1Rows([db("d1", "cache")], new Map([["d1", dstat({ readQueries: 5 })]]))
    expect(rows[0]?.cells[6]).toBe("4.0KB")
  })
})

describe("ordering and filtering", () => {
  const rows: ReadonlyArray<Row> = [
    { key: "a", name: "zeta", cells: [], severity: "ok" },
    { key: "b", name: "alpha", cells: [], severity: "bad" },
    { key: "c", name: "beta", cells: [], severity: "warn" },
    { key: "d", name: "gamma", cells: [], severity: "unknown" },
  ]

  it("puts the worst first and breaks ties by name so rows do not jump between refreshes", () => {
    expect(bySeverity(rows).map((r) => r.name)).toEqual(["alpha", "beta", "gamma", "zeta"])
  })

  it("filters by substring, case-insensitively", () => {
    expect(filterByName(rows, "ET").map((r) => r.name)).toEqual(["zeta", "beta"])
    expect(filterByName(rows, "  ").length).toBe(4)
  })
})
