/**
 * What the station needs from Cloudflare, as the narrowest interfaces that will do.
 *
 * The real bindings (D1Database, R2Bucket, Queue, RateLimit) satisfy these structurally, and so
 * do the in-memory stand-ins the tests use. Nothing here imports Cloudflare's types.
 */

export interface SqlStatement {
  bind(...values: unknown[]): SqlStatement
  first<T = Record<string, unknown>>(): Promise<T | null>
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>
  run(): Promise<unknown>
}

export interface SqlDatabase {
  prepare(sql: string): SqlStatement
  /** Runs the statements in one transaction: all of them apply or none do. */
  batch(statements: SqlStatement[]): Promise<unknown[]>
}

export interface ObjectBucket {
  put(
    key: string,
    value: Uint8Array,
    options?: { customMetadata?: Record<string, string> },
  ): Promise<unknown>
  get(key: string): Promise<{ arrayBuffer(): Promise<ArrayBuffer> } | null>
  delete(keys: string[]): Promise<void>
}

export interface MessageQueue<T> {
  send(body: T, options?: { contentType?: "v8" | "json" }): Promise<unknown>
}

export interface RateLimiter {
  /** `delta` is how many units this call uses up; it defaults to 1. */
  limit(options: { key: string; delta?: number }): Promise<{ success: boolean }>
}

export interface WaitUntil {
  waitUntil(promise: Promise<unknown>): void
  readonly access?: {
    readonly aud: string
    getIdentity(): Promise<{ email?: string; service_token_status?: boolean } | undefined>
  }
}

export interface EmailBinding {
  send(message: { from: string; to: string; subject: string; text: string }): Promise<unknown>
}

/** One error event on its way from ingest to the consumer: scrubbed, trimmed and gzipped. */
interface QueuedEvent {
  readonly kind: "event"
  readonly projectId: number
  readonly eventId: string
  readonly receivedAt: number
  /** The event as gzipped JSON. Stored as it is when a raw copy is kept. */
  readonly gz: Uint8Array
}

// Production keeps the v1 format so messages can drain across deploys. Older consumers reject
// v2 staging messages instead of counting them as production if the Worker is rolled back.
export type EventMessage = QueuedEvent &
  ({ readonly v: 1 } | { readonly v: 2; readonly environment: string })

export type StationMessage = EventMessage

export interface QueuedMessage<T> {
  readonly id: string
  readonly body: T
  readonly attempts: number
  ack(): void
  retry(options?: { delaySeconds?: number }): void
}

export interface MessageBatch<T> {
  readonly messages: ReadonlyArray<QueuedMessage<T>>
}

export interface Env {
  readonly DB: SqlDatabase
  readonly EVENTS: ObjectBucket
  readonly QUEUE: MessageQueue<StationMessage>
  /** Counts events per project. */
  readonly PROJECT_LIMITER: RateLimiter
  /** Counts events per repeated error, so one loop cannot use up a project's room. */
  readonly ISSUE_LIMITER: RateLimiter
  readonly EMAIL?: EmailBinding
  readonly ALERT_FROM?: string
  readonly ALERT_TO?: string
  readonly DASHBOARD_AUD?: string
  readonly STATION_URL?: string
  readonly CF_ANALYTICS_ACCOUNT_ID?: string
  readonly CF_ANALYTICS_TOKEN?: string
  /**
   * A secret: the first admin token, used to create the others. Without it the API has no way
   * in, which is the safe state for a station nobody has set up yet.
   */
  readonly ADMIN_TOKEN?: string
}
