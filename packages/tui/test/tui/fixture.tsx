/** A snapshot with something in every pane, shared by the component tests. */
import type {
  D1Stat,
  D1Summary,
  FleetStat,
  QueueStat,
  QueueSummary,
  WorkerSummary,
} from "@kvwn/core"
import type { Snapshot } from "../../src/snapshot.ts"

export const worker = (name: string): WorkerSummary => ({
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

export const queue = (id: string, name: string, consumers: number): QueueSummary => ({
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

export const db = (id: string, name: string): D1Summary => ({
  id,
  name,
  version: "production",
  createdAt: undefined,
  numTables: 3,
  fileSize: 4096,
})

export const snap = (over: Partial<Snapshot> = {}): Snapshot => ({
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
          "q1",
          {
            queueId: "q1",
            writes: 2050,
            reads: 2116,
            deletes: 2130,
            bytes: 1,
            lagMs: 7800,
            retries: 0,
            dlq: 0,
            backlogMessages: 3,
            backlogBytes: 10,
          },
        ],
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
  d1: {
    ok: true,
    data: {
      databases: [db("d1", "primary-store")],
      stats: new Map<string, D1Stat>([
        [
          "d1",
          {
            databaseId: "d1",
            readQueries: 96_299,
            writeQueries: 0,
            rowsRead: 304_264_835,
            rowsWritten: 0,
            p90Ms: 2.17,
            sizeBytes: 121_368_576,
          },
        ],
      ]),
      statsFailure: undefined,
    },
  },
  ...over,
})
