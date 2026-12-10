import { Effect, Layer, Redacted, Schema } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"
import { describe, expect, it } from "vitest"
import { CloudflareAuth } from "../src/auth.ts"
import { CloudflareApi, layerCloudflareApi } from "../src/cloudflare/api.ts"
import { CloudflareApiError } from "../src/errors.ts"

type Handler = (req: {
  url: string
  method: string
  headers: Record<string, string>
  body: string
}) => {
  status?: number
  body: unknown
}

/** Build a stub HttpClient that records requests and answers from a handler. */
const stubClient = (handler: Handler, calls: Array<{ url: string; method: string }> = []) =>
  HttpClient.make((request) =>
    Effect.sync(() => {
      const headers: Record<string, string> = {}
      for (const [k, v] of Object.entries(request.headers)) headers[k.toLowerCase()] = String(v)
      let body = ""
      const b = request.body
      if (b._tag === "Uint8Array") body = new TextDecoder().decode(b.body)
      calls.push({ url: request.url, method: request.method })
      const out = handler({ url: request.url, method: request.method, headers, body })
      return HttpClientResponse.fromWeb(
        request,
        new Response(JSON.stringify(out.body), {
          status: out.status ?? 200,
          headers: { "content-type": "application/json" },
        }),
      )
    }),
  )

const authLayer = Layer.succeed(CloudflareAuth, {
  credential: Effect.succeed({ token: Redacted.make("tok_123"), source: "env" as const }),
})

const makeLayer = (handler: Handler, calls?: Array<{ url: string; method: string }>) =>
  layerCloudflareApi({ accountId: "acc_1" }).pipe(
    Layer.provide(authLayer),
    Layer.provide(Layer.succeed(HttpClient.HttpClient, stubClient(handler, calls))),
  )

const Item = Schema.Struct({ id: Schema.String })

describe("CloudflareApi", () => {
  it("GETs with bearer auth and decodes the result envelope", async () => {
    const calls: Array<{ url: string; method: string }> = []
    let seenAuth = ""
    const layer = makeLayer((req) => {
      seenAuth = req.headers.authorization ?? ""
      return {
        body: { success: true, errors: [], messages: [], result: [{ id: "a" }, { id: "b" }] },
      }
    }, calls)
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const api = yield* CloudflareApi
        return yield* api.get("/workers/scripts", Schema.Array(Item))
      }).pipe(Effect.provide(layer)),
    )
    expect(result).toEqual([{ id: "a" }, { id: "b" }])
    expect(seenAuth).toBe("Bearer tok_123")
    expect(calls[0]?.url).toBe(
      "https://api.cloudflare.com/client/v4/accounts/acc_1/workers/scripts",
    )
  })

  it("maps an API error envelope to CloudflareApiError with code", async () => {
    const layer = makeLayer(() => ({
      status: 403,
      body: {
        success: false,
        errors: [{ code: 10000, message: "Authentication error" }],
        result: null,
      },
    }))
    const err = await Effect.runPromise(
      Effect.gen(function* () {
        const api = yield* CloudflareApi
        return yield* api.get("/workers/scripts", Schema.Array(Item))
      }).pipe(Effect.flip, Effect.provide(layer)),
    )
    expect(err).toBeInstanceOf(CloudflareApiError)
    const e = err as CloudflareApiError
    expect(e.status).toBe(403)
    expect(e.code).toBe(10000)
    expect(e.isAuthError).toBe(true)
    expect(e.endpoint).toBe("/workers/scripts")
  })

  it("retries transient 5xx responses and then succeeds", async () => {
    let n = 0
    const layer = makeLayer(() => {
      n++
      return n < 3
        ? { status: 502, body: { success: false, errors: [{ code: 1, message: "bad gateway" }] } }
        : { body: { success: true, errors: [], result: [{ id: "ok" }] } }
    })
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const api = yield* CloudflareApi
        return yield* api.get("/x", Schema.Array(Item))
      }).pipe(Effect.provide(layer)),
    )
    expect(result).toEqual([{ id: "ok" }])
    expect(n).toBe(3)
  })

  it("POSTs a JSON body", async () => {
    let seen = ""
    const layer = makeLayer((req) => {
      seen = req.body
      return { body: { success: true, errors: [], result: { id: "z" } } }
    })
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const api = yield* CloudflareApi
        return yield* api.post("/y", { hello: "world" }, Item)
      }).pipe(Effect.provide(layer)),
    )
    expect(result).toEqual({ id: "z" })
    expect(JSON.parse(seen)).toEqual({ hello: "world" })
  })

  it("exposes accountId", async () => {
    const layer = makeLayer(() => ({ body: {} }))
    const id = await Effect.runPromise(
      Effect.gen(function* () {
        return (yield* CloudflareApi).accountId
      }).pipe(Effect.provide(layer)),
    )
    expect(id).toBe("acc_1")
  })
})
