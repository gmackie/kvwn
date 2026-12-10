import { readFileSync } from "node:fs"
import { Effect, Layer, Redacted } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"
import { CloudflareAuth } from "../src/auth.ts"
import { layerCloudflareApi } from "../src/cloudflare/api.ts"

export type FixtureRoute =
  | { status?: number; body: unknown }
  /** A verbatim body, for passthroughs like multipart `content/v2`. */
  | { status?: number; raw: string; contentType: string }
  | ((body: string) => { status?: number; body: unknown })

/** Route key is `METHOD /path-after-account` e.g. `GET /workers/scripts`. */
export const fixtureLayer = (routes: Record<string, FixtureRoute>, calls: Array<string> = []) => {
  const client = HttpClient.make((request) =>
    Effect.sync(() => {
      const url = new URL(request.url)
      const path = url.pathname
        .replace(/^\/client\/v4\/accounts\/[^/]+/, "")
        .replace(/^\/client\/v4/, "")
      const key = `${request.method} ${path}${url.search}`
      calls.push(key)
      const route = routes[key] ?? routes[`${request.method} ${path}`]
      if (!route) {
        return HttpClientResponse.fromWeb(
          request,
          new Response(
            JSON.stringify({
              success: false,
              errors: [{ code: 7003, message: `no fixture for ${key}` }],
            }),
            {
              status: 404,
              headers: { "content-type": "application/json" },
            },
          ),
        )
      }
      let bodyText = ""
      if (request.body._tag === "Uint8Array") bodyText = new TextDecoder().decode(request.body.body)
      const out = typeof route === "function" ? route(bodyText) : route
      if ("raw" in out) {
        return HttpClientResponse.fromWeb(
          request,
          new Response(out.raw, {
            status: out.status ?? 200,
            headers: { "content-type": out.contentType },
          }),
        )
      }
      return HttpClientResponse.fromWeb(
        request,
        new Response(JSON.stringify(out.body), {
          status: out.status ?? 200,
          headers: { "content-type": "application/json" },
        }),
      )
    }),
  )
  return layerCloudflareApi({ accountId: "acc_test" }).pipe(
    Layer.provide(
      Layer.succeed(CloudflareAuth, {
        credential: Effect.succeed({ token: Redacted.make("tok_test"), source: "env" as const }),
      }),
    ),
    Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
  )
}

export const loadFixture = async (name: string): Promise<{ status?: number; body: unknown }> => {
  const text = readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), "utf8")
  return { body: JSON.parse(text) }
}

export type FgFixtureRoute =
  | { status?: number; body: unknown }
  | { status?: number; raw: string; contentType: string }
  | ((url: URL) => { status?: number; body: unknown })
