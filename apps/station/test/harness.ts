/**
 * In-memory stand-ins for the station's Cloudflare bindings.
 *
 * The database is real SQLite (Node's built-in `node:sqlite`) with the real migrations applied,
 * so the SQL in the station is exercised as written. D1 is SQLite, and `batch` here is one
 * transaction, as it is in D1.
 */

import { readFileSync, readdirSync } from "node:fs"
import { dirname, join } from "node:path"
import { DatabaseSync, type SQLInputValue } from "node:sqlite"
import { fileURLToPath } from "node:url"
import type {
  Env,
  MessageBatch,
  MessageQueue,
  ObjectBucket,
  QueuedMessage,
  RateLimiter,
  SqlDatabase,
  SqlStatement,
  StationMessage,
  WaitUntil,
} from "../src/env.ts"
import { forgetProjects } from "../src/projects.ts"
import { resetUsage, timing } from "../src/usage.ts"

const here = dirname(fileURLToPath(import.meta.url))
const migrationsDir = join(here, "..", "migrations")
export const intakeFixtures = join(here, "..", "..", "..", "packages", "intake", "test", "fixtures")

export const fixtureBytes = (name: string): Uint8Array =>
  new Uint8Array(readFileSync(join(intakeFixtures, name)))

export interface TestDb extends SqlDatabase {
  readonly raw: DatabaseSync
  /** How many of the next `batch` calls fail outright, as when D1 is unavailable. */
  failBatches: number
  /** A batch that writes a value containing this text fails, as one bad row would make it. */
  poison: string | undefined
  rows<T = Record<string, unknown>>(sql: string, ...params: SQLInputValue[]): T[]
}

interface TestStatement extends SqlStatement {
  readonly params: ReadonlyArray<SQLInputValue>
}

export function makeDb(): TestDb {
  const raw = new DatabaseSync(":memory:")
  for (const file of readdirSync(migrationsDir).sort()) {
    raw.exec(readFileSync(join(migrationsDir, file), "utf8"))
  }
  const statement = (sql: string, params: SQLInputValue[]): TestStatement => ({
    params,
    bind: (...values: unknown[]) => statement(sql, values as SQLInputValue[]),
    first: async <T>() => (raw.prepare(sql).get(...params) as T | undefined) ?? null,
    all: async <T>() => ({ results: raw.prepare(sql).all(...params) as T[] }),
    run: async () => raw.prepare(sql).run(...params),
  })
  let queue: Promise<unknown> = Promise.resolve()
  const db: TestDb = {
    raw,
    failBatches: 0,
    poison: undefined,
    prepare: (sql) => statement(sql, []),
    batch(statements) {
      // D1 runs each batch as its own transaction. One SQLite connection cannot hold two at
      // once, so batches that overlap in time are run one after another here.
      const run = async (): Promise<unknown[]> => {
        if (db.failBatches > 0) {
          db.failBatches -= 1
          throw new Error("D1 is unavailable")
        }
        const poison = db.poison
        const poisoned =
          poison !== undefined &&
          (statements as TestStatement[]).some((s) =>
            s.params.some((p) => typeof p === "string" && p.includes(poison)),
          )
        raw.exec("BEGIN")
        try {
          const out: unknown[] = []
          for (const s of statements) out.push(await s.run())
          if (poisoned) throw new Error("constraint failed")
          raw.exec("COMMIT")
          return out
        } catch (error) {
          raw.exec("ROLLBACK")
          throw error
        }
      }
      const result = queue.then(run, run)
      queue = result.catch(() => undefined)
      return result
    },
    rows: <T>(sql: string, ...params: SQLInputValue[]) => raw.prepare(sql).all(...params) as T[],
  }
  return db
}

export interface TestBucket extends ObjectBucket {
  readonly objects: Map<string, Uint8Array>
}

export function makeBucket(): TestBucket {
  const objects = new Map<string, Uint8Array>()
  return {
    objects,
    async put(key, value) {
      objects.set(key, value)
    },
    async get(key) {
      const value = objects.get(key)
      return value ? { arrayBuffer: async () => new Uint8Array(value).buffer } : null
    },
    async delete(keys) {
      for (const key of keys) objects.delete(key)
    },
  }
}

export interface TestQueue extends MessageQueue<StationMessage> {
  readonly sent: StationMessage[]
  /** Hand everything sent so far to a consumer as one batch, and forget it. */
  drain(): MessageBatch<StationMessage> & { acked: string[]; retried: string[] }
}

export function makeQueue(): TestQueue {
  const sent: StationMessage[] = []
  return {
    sent,
    async send(body) {
      sent.push(body)
    },
    drain() {
      const acked: string[] = []
      const retried: string[] = []
      const messages: QueuedMessage<StationMessage>[] = sent.splice(0).map((body, i) => ({
        id: `m${i}`,
        body,
        attempts: 1,
        ack: () => void acked.push(`m${i}`),
        retry: () => void retried.push(`m${i}`),
      }))
      return { messages, acked, retried }
    },
  }
}

/** A limiter that allows `units` per key and never forgets, like one minute that never ends. */
export function makeLimiter(
  units: number,
): RateLimiter & { reset(): void; used: Map<string, number> } {
  const used = new Map<string, number>()
  return {
    used,
    reset: () => used.clear(),
    async limit({ key, delta = 1 }) {
      const next = (used.get(key) ?? 0) + delta
      used.set(key, next)
      return { success: next <= units }
    },
  }
}

export interface Harness {
  readonly env: Env
  readonly db: TestDb
  readonly bucket: TestBucket
  readonly queue: TestQueue
  readonly ctx: WaitUntil & { settle(): Promise<void> }
}

export const KEY = "1".repeat(32)
export const OTHER_KEY = "2".repeat(32)

/** A station with project 7 (key `KEY`) and project 8 (key `OTHER_KEY`). */
export function makeHarness(): Harness {
  forgetProjects()
  resetUsage()
  // The scheduled write of usage counts happens at once, unless a test takes control of it.
  timing.wait = async () => undefined
  const db = makeDb()
  const bucket = makeBucket()
  const queue = makeQueue()
  db.raw.exec(`
    INSERT INTO projects (id, slug, name, created_at) VALUES (7, 'fixture-app', 'Fixture app', 0), (8, 'other-app', 'Other app', 0);
    INSERT INTO project_keys (public_key, project_id, created_at) VALUES ('${KEY}', 7, 0), ('${OTHER_KEY}', 8, 0);
  `)
  const waiting: Promise<unknown>[] = []
  return {
    db,
    bucket,
    queue,
    env: {
      DB: db,
      EVENTS: bucket,
      QUEUE: queue,
      // The same fixed sizes as wrangler.jsonc gives the real bindings.
      PROJECT_LIMITER: makeLimiter(6000),
      ISSUE_LIMITER: makeLimiter(600),
    },
    ctx: {
      waitUntil: (promise) => void waiting.push(promise),
      settle: async () => {
        await Promise.all(waiting.splice(0))
      },
    },
  }
}

const encoder = new TextEncoder()

/** An envelope with one item per `[type, payload]`, in the JavaScript SDKs' form. */
export function envelope(
  items: ReadonlyArray<readonly [string, unknown]>,
  header: object = {},
): Uint8Array {
  const lines = [JSON.stringify(header)]
  for (const [type, payload] of items) lines.push(JSON.stringify({ type }), JSON.stringify(payload))
  return encoder.encode(lines.join("\n"))
}

export function post(
  path: string,
  body: Uint8Array | string,
  headers: Record<string, string> = {},
): Request {
  return new Request(`https://station.invalid${path}`, {
    method: "POST",
    body: body as NonNullable<RequestInit["body"]>,
    headers,
  })
}

/** An error event that groups by `message` and the function `fn`. */
export function errorEvent(
  message: string,
  fn = "checkout",
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    platform: "node",
    level: "error",
    release: "fixture-app@1.4.2",
    environment: "production",
    exception: {
      values: [
        {
          type: "TypeError",
          value: message,
          mechanism: { type: "generic", handled: true },
          stacktrace: {
            frames: [
              { filename: "/srv/app/src/checkout.mjs", function: fn, lineno: 31, in_app: true },
            ],
          },
        },
      ],
    },
    ...extra,
  }
}
