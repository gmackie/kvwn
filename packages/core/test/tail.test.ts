import type { AddressInfo } from "node:net"
import { Effect, Layer, Stream } from "effect"
import { afterEach, describe, expect, it } from "vitest"
import { type WebSocket, WebSocketServer } from "ws"
import {
  layerTail,
  layerTailWebSocketConstructor,
  Tail,
  TAIL_USER_AGENT,
  type TailEvent,
} from "../src/cloudflare/tail.ts"
import { fixtureLayer, loadFixture } from "./helpers.ts"

interface TailFixture {
  cases: Record<string, { message: unknown }>
}
const fixture = (await loadFixture("tail-messages")).body as TailFixture
const frame = (name: string) => JSON.stringify(fixture.cases[name]!.message)

const WORKER = "demo-shop"
const POST = `POST /workers/scripts/${WORKER}/tails`
const del = (id: string) => `DELETE /workers/scripts/${WORKER}/tails/${id}`
const hours = (n: number) => new Date(Date.now() + n * 3_600_000).toISOString()

/** A throwaway ws server; `onConnection` is called with the 1-based connection index. */
const startServer = async (onConnection: (socket: WebSocket, n: number) => void) => {
  const server = new WebSocketServer({
    host: "127.0.0.1",
    port: 0,
    handleProtocols: (p) => [...p][0]!,
  })
  await new Promise<void>((resolve, reject) => {
    server.once("listening", () => resolve())
    server.once("error", reject)
  })
  let n = 0
  const protocols: Array<string> = []
  const userAgents: Array<string | undefined> = []
  server.on("connection", (socket, req) => {
    n += 1
    userAgents.push(req.headers["user-agent"])
    protocols.push(req.headers["sec-websocket-protocol"] ?? "")
    onConnection(socket, n)
  })
  const port = (server.address() as AddressInfo).port
  return { server, url: `ws://127.0.0.1:${port}`, connections: () => n, protocols, userAgents }
}

const servers: Array<WebSocketServer> = []
afterEach(async () => {
  for (const s of servers.splice(0)) {
    for (const c of s.clients) c.terminate()
    await new Promise((r) => s.close(() => r(undefined)))
  }
})

const layerFor = (
  url: string,
  calls: Array<string>,
  bodies: Array<string>,
  expiries: Array<string> = [],
) => {
  let created = 0
  return layerTail.pipe(
    Layer.provide(layerTailWebSocketConstructor),
    Layer.provide(
      fixtureLayer(
        {
          [POST]: (body) => {
            created += 1
            bodies.push(body)
            return {
              body: {
                success: true,
                errors: [],
                result: {
                  id: `tail-${created}`,
                  url,
                  expires_at: expiries[created - 1] ?? hours(2),
                },
              },
            }
          },
          [del("tail-1")]: { body: { success: true, errors: [], result: null } },
          [del("tail-2")]: { body: { success: true, errors: [], result: null } },
          [del("tail-3")]: { body: { success: true, errors: [], result: null } },
        },
        calls,
      ),
    ),
  )
}

const fast = { initialMs: 10, maxMs: 50, maxAttempts: 10 }

describe("Tail.open", () => {
  it("yields invocations and info, reconnects after a close, and deletes the tail on scope close", async () => {
    const { server, url, connections, protocols, userAgents } = await startServer((socket, n) => {
      if (n === 1) {
        socket.send(frame("fetch-ok"))
        socket.send(frame("overload"))
        socket.send(frame("fetch-404"))
        setTimeout(() => socket.close(1011, "server going away"), 30)
      } else {
        socket.send(frame("scheduled"))
      }
    })
    servers.push(server)
    const calls: Array<string> = []
    const bodies: Array<string> = []

    const events = await Effect.runPromise(
      Effect.gen(function* () {
        const tail = yield* Tail
        return yield* tail
          .open(WORKER, {
            filters: { outcome: ["ok", "exception"], method: ["GET"], search: "checkout" },
            backoff: fast,
          })
          .pipe(Stream.take(5), Stream.runCollect)
      }).pipe(Effect.provide(layerFor(url, calls, bodies))),
    )

    const tags = events.map((e: TailEvent) => e._tag)
    expect(tags).toEqual(["invocation", "info", "invocation", "reconnected", "invocation"])
    const first = events[0] as Extract<TailEvent, { _tag: "invocation" }>
    expect(first.invocation).toMatchObject({
      requestId: "0000000000000028",
      status: 200,
      source: "tail",
    })
    const info = events[1] as Extract<TailEvent, { _tag: "info" }>
    expect(info.message).toContain("overloaded")
    const reconnected = events[3] as Extract<TailEvent, { _tag: "reconnected" }>
    expect(reconnected.attempt).toBe(1)
    expect(Date.parse(reconnected.at)).not.toBeNaN()
    const last = events[4] as Extract<TailEvent, { _tag: "invocation" }>
    expect(last.invocation.trigger).toEqual({ type: "scheduled", cron: "* * * * *" })

    expect(connections()).toBe(2)
    expect(userAgents).toEqual([TAIL_USER_AGENT, TAIL_USER_AGENT])
    expect(protocols).toEqual(["trace-v1", "trace-v1"])
    // wrangler-compatible filter body
    expect(JSON.parse(bodies[0]!)).toEqual({
      filters: [{ outcome: ["ok", "exception"] }, { method: ["GET"] }, { query: "checkout" }],
    })
    // a fresh tail per connection; the first is deleted on reconnect, the last on scope close
    expect(calls.filter((c) => c === POST)).toHaveLength(2)
    expect(calls).toContain(del("tail-1"))
    expect(calls[calls.length - 1]).toBe(del("tail-2"))
  })

  it("re-creates the tail session before expires_at", async () => {
    const { server, url, connections } = await startServer((socket, n) => {
      socket.send(frame(n === 1 ? "fetch-ok" : "fetch-404"))
    })
    servers.push(server)
    const calls: Array<string> = []
    // Renewal fires 60s before expiry, i.e. ~300ms after connecting: after the first frame lands.
    const soon = new Date(Date.now() + 60_300).toISOString()

    const events = await Effect.runPromise(
      Effect.gen(function* () {
        const tail = yield* Tail
        return yield* tail.open(WORKER, { backoff: fast }).pipe(Stream.take(3), Stream.runCollect)
      }).pipe(Effect.provide(layerFor(url, calls, [], [soon, hours(2)]))),
    )

    expect(events.map((e: TailEvent) => e._tag)).toEqual(["invocation", "info", "invocation"])
    expect((events[1] as Extract<TailEvent, { _tag: "info" }>).message).toMatch(/renew/i)
    expect(connections()).toBe(2)
    expect(calls.filter((c) => c === POST)).toHaveLength(2)
    expect(calls).toContain(del("tail-1"))
    expect(calls[calls.length - 1]).toBe(del("tail-2"))
  })

  it("fails with TailError after the reconnect budget is exhausted", async () => {
    // Nothing listens on this port after the server closes.
    const { server, url } = await startServer(() => {})
    servers.push(server)
    await new Promise((r) => server.close(() => r(undefined)))
    servers.pop()
    const calls: Array<string> = []

    const exit = await Effect.runPromiseExit(
      Effect.gen(function* () {
        const tail = yield* Tail
        return yield* tail
          .open(WORKER, { backoff: { initialMs: 1, maxMs: 5, maxAttempts: 2 } })
          .pipe(Stream.runCollect)
      }).pipe(Effect.provide(layerFor(url, calls, []))),
    )

    expect(exit._tag).toBe("Failure")
    const err = exit._tag === "Failure" ? (exit.cause as { failures?: unknown }) : undefined
    expect(JSON.stringify(err)).toContain("TailError")
    expect(JSON.stringify(err)).toContain("2 attempts")
  })

  it("surfaces a tail creation failure as TailError", async () => {
    const calls: Array<string> = []
    const layer = layerTail.pipe(
      Layer.provide(layerTailWebSocketConstructor),
      Layer.provide(
        fixtureLayer(
          {
            [POST]: {
              status: 403,
              body: { success: false, errors: [{ code: 10000, message: "Authentication error" }] },
            },
          },
          calls,
        ),
      ),
    )
    const exit = await Effect.runPromiseExit(
      Effect.gen(function* () {
        const tail = yield* Tail
        return yield* tail.open(WORKER).pipe(Stream.runCollect)
      }).pipe(Effect.provide(layer)),
    )
    expect(exit._tag).toBe("Failure")
    expect(JSON.stringify(exit)).toContain("TailError")
    expect(JSON.stringify(exit)).toContain("Authentication error")
  })
})
