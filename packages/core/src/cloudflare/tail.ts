/**
 * Live tail: `POST /workers/scripts/{name}/tails` → websocket (subprotocol `trace-v1`) → stream of
 * `TailEvent`. Reconnects with bounded backoff, renews the tail session before `expires_at`, and
 * deletes the tail server-side when the stream's scope closes.
 */

import { Context, Effect, Layer, Queue, Result, Schema, Stream } from "effect"
import { Socket } from "effect/socket"
import WS from "ws"
import { type CloudflareApiError, TailError } from "../errors.ts"
import type { Invocation, Outcome } from "../model/invocation.ts"
import { invocationFromTraceFrame, parseTraceMessage } from "../model/trace.ts"
import { KVWN_VERSION } from "../version.ts"
import { CloudflareApi } from "./api.ts"

export const TRACE_VERSION = "trace-v1"
export const TAIL_USER_AGENT = `kvwn/${KVWN_VERSION}`
/** Re-create the tail session this long before the server's `expires_at`. */
export const TAIL_RENEW_BEFORE_MS = 60_000
/** Keep-alive ping cadence; a missed pong terminates the socket so the reconnect loop kicks in. */
export const TAIL_PING_INTERVAL_MS = 30_000
export const TAIL_OPEN_TIMEOUT_MS = 15_000

/** A create failure is fatal only if no session has ever opened (bad name, missing scope). */
export const isFatalCreateFailure = (
  failure: { readonly kind: string },
  everOpened: boolean,
): boolean => failure.kind === "create" && !everOpened

export interface TailFilters {
  readonly outcome?: ReadonlyArray<Outcome> | undefined
  readonly method?: ReadonlyArray<string> | undefined
  /** Server-side substring match over log messages (wrangler's `query`). */
  readonly search?: string | undefined
  /** Response statuses to keep; the tail API has no status filter, so this is applied locally. */
  readonly status?: ReadonlyArray<number> | undefined
}

export interface TailBackoff {
  readonly initialMs?: number | undefined
  readonly maxMs?: number | undefined
  /** Consecutive failed reconnects tolerated before the stream fails. */
  readonly maxAttempts?: number | undefined
}

export interface TailOpenOptions {
  readonly filters?: TailFilters | undefined
  readonly backoff?: TailBackoff | undefined
}

export type TailEvent =
  | { readonly _tag: "invocation"; readonly invocation: Invocation }
  | { readonly _tag: "reconnected"; readonly at: string; readonly attempt: number }
  | { readonly _tag: "info"; readonly message: string }

export interface TailShape {
  readonly open: (worker: string, options?: TailOpenOptions) => Stream.Stream<TailEvent, TailError>
}

export class Tail extends Context.Service<Tail, TailShape>()("kvwn/Tail") {}

interface ResolvedBackoff {
  readonly initialMs: number
  readonly maxMs: number
  readonly maxAttempts: number
}
const DEFAULT_BACKOFF: ResolvedBackoff = { initialMs: 200, maxMs: 5_000, maxAttempts: 10 }

/** wrangler-compatible `{ filters: [...] }` request body for tail creation. */
export const tailFilterBody = (
  filters?: TailFilters,
): { filters: ReadonlyArray<Record<string, unknown>> } => {
  const out: Array<Record<string, unknown>> = []
  if (filters?.outcome && filters.outcome.length > 0) out.push({ outcome: [...filters.outcome] })
  if (filters?.method && filters.method.length > 0) out.push({ method: [...filters.method] })
  if (filters?.search) out.push({ query: filters.search })
  return { filters: out }
}

const TailWire = Schema.Struct({
  id: Schema.String,
  url: Schema.String,
  expires_at: Schema.String,
})

/**
 * `ws`-backed WebSocket constructor: sets the `User-Agent` header (Cloudflare's tail endpoint expects
 * one, like wrangler sends) and runs keep-alive pings, terminating the socket on a missed pong.
 */
export const layerTailWebSocketConstructor = Layer.succeed(Socket.WebSocketConstructor)(
  (url, options) => {
    const client =
      typeof options === "object" && !Array.isArray(options) ? options : { protocols: options }
    const ws = new WS(url, client.protocols, {
      headers: { ...client.headers, "User-Agent": TAIL_USER_AGENT },
    })
    let awaitingPong = false
    const timer = setInterval(() => {
      if (ws.readyState !== WS.OPEN) return
      if (awaitingPong) {
        ws.terminate()
        return
      }
      awaitingPong = true
      ws.ping()
    }, TAIL_PING_INTERVAL_MS)
    timer.unref()
    ws.on("pong", () => {
      awaitingPong = false
    })
    // Effect attaches its own listeners via addEventListener; this one only prevents an unhandled
    // 'error' emit after Effect has detached (e.g. a late failure following close).
    ws.on("error", () => {})
    ws.once("close", () => clearInterval(timer))
    return ws
  },
)

type SessionFailure =
  | { readonly kind: "create"; readonly error: CloudflareApiError }
  | { readonly kind: "socket"; readonly error: Socket.SocketError }

const describeFailure = (f: SessionFailure): string =>
  f.kind === "create" ? `could not create tail: ${f.error.message}` : f.error.message

export const layerTail = Layer.effect(
  Tail,
  Effect.gen(function* () {
    const api = yield* CloudflareApi
    const wsConstructor = yield* Socket.WebSocketConstructor
    const decoder = new TextDecoder()

    const open: TailShape["open"] = (worker, options) =>
      Stream.callback<TailEvent, TailError>((queue) =>
        Effect.gen(function* () {
          const backoff: ResolvedBackoff = {
            initialMs: options?.backoff?.initialMs ?? DEFAULT_BACKOFF.initialMs,
            maxMs: options?.backoff?.maxMs ?? DEFAULT_BACKOFF.maxMs,
            maxAttempts: options?.backoff?.maxAttempts ?? DEFAULT_BACKOFF.maxAttempts,
          }
          const path = `/workers/scripts/${encodeURIComponent(worker)}/tails`
          const body = tailFilterBody(options?.filters)
          const statusSet =
            options?.filters?.status && options.filters.status.length > 0
              ? new Set(options.filters.status)
              : undefined
          const emit = (event: TailEvent) => {
            Queue.offerUnsafe(queue, event)
          }

          const handle = (data: string | Uint8Array) => {
            const text = typeof data === "string" ? data : decoder.decode(data)
            const parsed = parseTraceMessage(text)
            if (parsed === undefined) return
            if (parsed._tag === "info") {
              emit({ _tag: "info", message: parsed.message })
              return
            }
            const invocation = invocationFromTraceFrame(worker, parsed.frame)
            if (statusSet && (invocation.status === undefined || !statusSet.has(invocation.status)))
              return
            emit({ _tag: "invocation", invocation })
          }

          /** True once the socket of the current session reached the open state. */
          let opened = false
          /** True once any session opened; a create failure after that is retried, not fatal. */
          let everOpened = false

          const session = (reconnectAttempt: number) =>
            Effect.gen(function* () {
              opened = false
              const tail = yield* api
                .post(path, body, TailWire)
                .pipe(Effect.mapError((error): SessionFailure => ({ kind: "create", error })))
              yield* Effect.addFinalizer(() => api.del(`${path}/${tail.id}`).pipe(Effect.ignore))
              const socket = yield* Socket.makeWebSocket(tail.url, {
                protocols: TRACE_VERSION,
                openTimeout: TAIL_OPEN_TIMEOUT_MS,
              }).pipe(Effect.provideService(Socket.WebSocketConstructor, wsConstructor))
              const run = Effect.gen(function* () {
                const { pull } = yield* socket.reader
                const { write } = yield* socket.writer
                opened = true
                everOpened = true
                // wrangler sends this first frame; the server accepts the tail either way.
                yield* write(JSON.stringify({ debug: false })).pipe(Effect.ignore)
                if (reconnectAttempt > 0) {
                  emit({
                    _tag: "reconnected",
                    at: new Date().toISOString(),
                    attempt: reconnectAttempt,
                  })
                }
                while (true) {
                  for (const frame of yield* pull) handle(frame)
                }
              }).pipe(Effect.mapError((error): SessionFailure => ({ kind: "socket", error })))
              const renewAt = Date.parse(tail.expires_at) - TAIL_RENEW_BEFORE_MS
              const renew = Number.isNaN(renewAt)
                ? Effect.never
                : Effect.sleep(Math.max(0, renewAt - Date.now()))
              return yield* Effect.raceFirst(run, renew)
            }).pipe(Effect.scoped)

          let reconnectAttempt = 0
          for (;;) {
            const result = yield* Effect.result(session(reconnectAttempt))
            if (Result.isSuccess(result)) {
              emit({ _tag: "info", message: "tail session renewed before expiry" })
              reconnectAttempt = 0
              continue
            }
            const failure = result.failure
            if (isFatalCreateFailure(failure, everOpened)) {
              yield* Queue.fail(queue, new TailError({ worker, message: describeFailure(failure) }))
              return
            }
            // A session that reached the open state resets the budget; this loss is attempt 1.
            if (opened) reconnectAttempt = 0
            reconnectAttempt += 1
            if (reconnectAttempt > backoff.maxAttempts) {
              const reason = describeFailure(failure)
              yield* Queue.fail(
                queue,
                new TailError({
                  worker,
                  message: `unable to reconnect after ${backoff.maxAttempts} attempts (${reason})`,
                  attempts: backoff.maxAttempts,
                }),
              )
              return
            }
            const delay = Math.min(backoff.maxMs, backoff.initialMs * 2 ** (reconnectAttempt - 1))
            yield* Effect.sleep(delay)
          }
        }),
      )

    return { open }
  }),
)
