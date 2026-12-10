import { Context, Effect, Layer, Redacted, Schedule, Schema } from "effect"
import { HttpClient, HttpClientRequest, type HttpClientResponse } from "effect/http"
import { CloudflareAuth } from "../auth.ts"
import { CloudflareApiError } from "../errors.ts"

export const CLOUDFLARE_API_BASE = "https://api.cloudflare.com/client/v4"

const ApiMessage = Schema.Struct({
  code: Schema.optional(Schema.Number),
  message: Schema.String,
})

/** The standard Cloudflare `{ success, errors, result }` envelope. */
const Envelope = Schema.Struct({
  success: Schema.Boolean,
  errors: Schema.optional(Schema.NullOr(Schema.Array(ApiMessage))),
  messages: Schema.optional(Schema.NullOr(Schema.Array(ApiMessage))),
  result: Schema.optional(Schema.Unknown),
  result_info: Schema.optional(Schema.Unknown),
})

/** Any schema whose decoding needs no services. */
// biome-ignore lint/suspicious/noExplicitAny: encoded side is irrelevant to callers
export type ResultSchema<A> = Schema.Codec<A, any, never, any>

export interface RequestOptions {
  /** `account` (default) prefixes `/accounts/{id}`; `root` uses the path as-is under /client/v4. */
  readonly scope?: "account" | "root"
  readonly query?: Record<string, string | number | boolean | undefined>
}

export interface CloudflareApiShape {
  readonly accountId: string
  readonly get: <A>(
    path: string,
    schema: ResultSchema<A>,
    options?: RequestOptions,
  ) => Effect.Effect<A, CloudflareApiError>
  readonly post: <A>(
    path: string,
    body: unknown,
    schema: ResultSchema<A>,
    options?: RequestOptions,
  ) => Effect.Effect<A, CloudflareApiError>
  readonly del: (path: string, options?: RequestOptions) => Effect.Effect<void, CloudflareApiError>
  /** Execute an authenticated request and hand back the raw response (multipart content etc). */
  readonly raw: (
    request: HttpClientRequest.HttpClientRequest,
  ) => Effect.Effect<HttpClientResponse.HttpClientResponse, CloudflareApiError>
}

export class CloudflareApi extends Context.Service<CloudflareApi, CloudflareApiShape>()(
  "kvwn/CloudflareApi",
) {}

export interface CloudflareApiConfig {
  readonly accountId: string
  readonly baseUrl?: string
}

const isTransientStatus = (status: number) => status === 429 || status >= 500

export const layerCloudflareApi = (config: CloudflareApiConfig) =>
  Layer.effect(
    CloudflareApi,
    Effect.gen(function* () {
      const auth = yield* CloudflareAuth
      const base = config.baseUrl ?? CLOUDFLARE_API_BASE
      const http = (yield* HttpClient.HttpClient).pipe(
        HttpClient.retryTransient({
          retryOn: "response-only",
          times: 3,
          schedule: Schedule.exponential("200 millis"),
        }),
      )

      const buildUrl = (path: string, options?: RequestOptions) => {
        const prefix = options?.scope === "root" ? base : `${base}/accounts/${config.accountId}`
        const url = new URL(`${prefix}${path}`)
        for (const [k, v] of Object.entries(options?.query ?? {})) {
          if (v !== undefined) url.searchParams.set(k, String(v))
        }
        return url.toString()
      }

      const authed = (request: HttpClientRequest.HttpClientRequest, endpoint: string) =>
        Effect.gen(function* () {
          const cred = yield* auth.credential.pipe(
            Effect.mapError(
              (e) =>
                new CloudflareApiError({
                  status: 0,
                  message: `${e.message} (${e.hint})`,
                  endpoint,
                }),
            ),
          )
          const req = request.pipe(HttpClientRequest.bearerToken(Redacted.value(cred.token)))
          return yield* http
            .execute(req)
            .pipe(
              Effect.mapError(
                (e) => new CloudflareApiError({ status: 0, message: e.message, endpoint }),
              ),
            )
        })

      const decodeEnvelope = <A>(
        response: HttpClientResponse.HttpClientResponse,
        schema: ResultSchema<A>,
        endpoint: string,
      ): Effect.Effect<A, CloudflareApiError> =>
        Effect.gen(function* () {
          const json = yield* response.json.pipe(
            Effect.mapError(
              (e) =>
                new CloudflareApiError({
                  status: response.status,
                  message: `invalid JSON from Cloudflare: ${e.message}`,
                  endpoint,
                }),
            ),
          )
          const envelope = yield* Schema.decodeUnknownEffect(Envelope)(json).pipe(
            Effect.mapError(
              (e) =>
                new CloudflareApiError({
                  status: response.status,
                  message: `unexpected response shape: ${e.message}`,
                  endpoint,
                }),
            ),
          )
          if (!envelope.success || response.status >= 400) {
            const first = envelope.errors?.[0]
            return yield* new CloudflareApiError({
              status: response.status,
              code: first?.code,
              message: first?.message ?? `HTTP ${response.status}`,
              endpoint,
            })
          }
          return yield* Schema.decodeUnknownEffect(schema)(envelope.result).pipe(
            Effect.mapError(
              (e) =>
                new CloudflareApiError({
                  status: response.status,
                  message: `result did not match schema: ${e.message}`,
                  endpoint,
                }),
            ),
          )
        })

      const get: CloudflareApiShape["get"] = (path, schema, options) =>
        Effect.gen(function* () {
          const response = yield* authed(HttpClientRequest.get(buildUrl(path, options)), path)
          return yield* decodeEnvelope(response, schema, path)
        })

      const post: CloudflareApiShape["post"] = (path, body, schema, options) =>
        Effect.gen(function* () {
          const request = HttpClientRequest.post(buildUrl(path, options)).pipe(
            HttpClientRequest.bodyJsonUnsafe(body),
          )
          const response = yield* authed(request, path)
          return yield* decodeEnvelope(response, schema, path)
        })

      const del: CloudflareApiShape["del"] = (path, options) =>
        Effect.gen(function* () {
          const response = yield* authed(HttpClientRequest.delete(buildUrl(path, options)), path)
          if (response.status >= 400) {
            return yield* new CloudflareApiError({
              status: response.status,
              message: `HTTP ${response.status}`,
              endpoint: path,
            })
          }
        })

      const raw: CloudflareApiShape["raw"] = (request) =>
        Effect.gen(function* () {
          // Callers pass an account-relative path so an embedded client can route it too;
          // expand it here into the real Cloudflare URL.
          const expanded = request.url.startsWith("/")
            ? HttpClientRequest.setUrl(request, buildUrl(request.url))
            : request
          const response = yield* authed(expanded, expanded.url)
          if (response.status >= 400) {
            return yield* new CloudflareApiError({
              status: response.status,
              message: `HTTP ${response.status}`,
              endpoint: request.url,
            })
          }
          return response
        })

      return { accountId: config.accountId, get, post, del, raw }
    }),
  )

export { isTransientStatus }
