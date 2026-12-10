/** The plain-text frame `--once` prints. Pure, so it runs under vitest on Node. */
import type { FleetStat, QueueStat, QueueSummary, WorkerSummary } from "@kvwn/core"
import { describe, expect, it } from "vitest"
import type { PaneFailure, Snapshot } from "../src/snapshot.ts"
import { renderText } from "../src/text.ts"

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
const failure: PaneFailure = {
  message: "Authentication error",
  fix: "set CLOUDFLARE_API_TOKEN",
  authRequired: true,
}

const snap = (over: Partial<Snapshot> = {}): Snapshot => ({
  at: 1_000_000,
  window: { from: 0, to: 3_600_000 },
  workers: {
    ok: true,
    data: {
      workers: [worker("api-edge"), worker("web-front")],
      stats: new Map<string, FleetStat>([
        ["api-edge", { requests: 12_400, errors: 318, p99Ms: 184 }],
        ["web-front", { requests: 48_100, errors: 2, p99Ms: 38 }],
      ]),
      statsFailure: undefined,
    },
  },
  queues: {
    ok: true,
    data: {
      queues: [queue("q1", "ingest-main", 1), queue("q2", "ingest-dlq", 0)],
      stats: new Map<string, QueueStat>([
        [
          "q2",
          {
            queueId: "q2",
            writes: 0,
            reads: 0,
            deletes: 0,
            bytes: 0,
            lagMs: undefined,
            retries: undefined,
            dlq: 0,
            backlogMessages: 14,
            backlogBytes: 900,
          },
        ],
      ]),
      statsFailure: undefined,
    },
  },
  d1: { ok: true, data: { databases: [], stats: new Map(), statsFailure: undefined } },
  ...over,
})

const render = (over: Partial<Snapshot> = {}, pane?: "workers" | "queues" | "d1") =>
  renderText({ snapshot: snap(over), account: "acc", refreshMs: 5000, now: 1_004_000, pane })

describe("renderText", () => {
  it("prints the header, every pane and its rows, worst first", () => {
    const out = render()
    expect(out).toContain("kvwn monitor  account acc  window 1h  updated 4.0s ago  every 5.0s")
    expect(out).toContain("WORKERS 2")
    expect(out).toContain("QUEUES 2")
    expect(out).toContain("D1 0")
    const lines = out.split("\n")
    const firstWorker = lines.find((l) => l.includes("api-edge") || l.includes("web-front")) ?? ""
    expect(firstWorker).toContain("api-edge")
    expect(
      lines
        .find((l) => l.includes("ingest-dlq"))
        ?.trimStart()
        .startsWith("!"),
    ).toBe(true)
  })

  it("prints only the requested pane", () => {
    const out = render({}, "queues")
    expect(out).toContain("QUEUES")
    expect(out).not.toContain("WORKERS")
    expect(out).not.toContain("D1")
  })

  it("names the fix for a failed pane and a degraded one", () => {
    const failed = render({ workers: { ok: false, failure } })
    expect(failed).toContain("unavailable: Authentication error")
    expect(failed).toContain("fix: set CLOUDFLARE_API_TOKEN")
    expect(failed).toContain("ingest-main")
    const degraded = render({
      d1: { ok: true, data: { databases: [], stats: undefined, statsFailure: failure } },
    })
    expect(degraded).toContain("statistics unavailable")
  })

  it("summarises rows beyond the limit rather than dropping them silently", () => {
    const many = Array.from({ length: 30 }, (_, i) => worker(`w${i}`))
    const out = renderText({
      snapshot: snap({
        workers: { ok: true, data: { workers: many, stats: new Map(), statsFailure: undefined } },
      }),
      account: "acc",
      refreshMs: 5000,
      limit: 5,
    })
    expect(out).toContain("… 25 more")
  })
})
