import { Context, Effect, FileSystem, Layer, Option, Redacted } from "effect"
import { HttpClient, HttpClientRequest, UrlParams } from "effect/http"
import { parse as parseToml, stringify as stringifyToml } from "smol-toml"
import { AuthError } from "./errors.ts"

// ── Wrangler OAuth config ────────────────────────────────────────────

export interface WranglerCredentials {
  readonly oauthToken: string
  readonly refreshToken?: string | undefined
  readonly expirationTime?: Date | undefined
  readonly scopes: ReadonlyArray<string>
}

/** Wrangler's public OAuth client id (from wrangler's source). */
export const WRANGLER_CLIENT_ID = "54d11594-84e4-41aa-b438-e81b8fa78ee7"
export const WRANGLER_TOKEN_URL = "https://dash.cloudflare.com/oauth2/token"

const EXPIRY_SKEW_MS = 60_000

export const parseWranglerConfig = (toml: string): Option.Option<WranglerCredentials> => {
  let doc: Record<string, unknown>
  try {
    doc = parseToml(toml) as Record<string, unknown>
  } catch {
    return Option.none()
  }
  const oauthToken = doc.oauth_token
  if (typeof oauthToken !== "string" || oauthToken.length === 0) return Option.none()
  const refreshToken = typeof doc.refresh_token === "string" ? doc.refresh_token : undefined
  const exp = doc.expiration_time
  const expirationTime =
    typeof exp === "string" && !Number.isNaN(Date.parse(exp))
      ? new Date(exp)
      : exp instanceof Date
        ? exp
        : undefined
  const scopes = Array.isArray(doc.scopes) ? doc.scopes.filter((s) => typeof s === "string") : []
  return Option.some({ oauthToken, refreshToken, expirationTime, scopes })
}

export const serializeWranglerConfig = (creds: WranglerCredentials): string =>
  stringifyToml({
    oauth_token: creds.oauthToken,
    ...(creds.expirationTime ? { expiration_time: creds.expirationTime.toISOString() } : {}),
    ...(creds.refreshToken ? { refresh_token: creds.refreshToken } : {}),
    scopes: [...creds.scopes],
  })

export const isExpired = (creds: WranglerCredentials, now: Date): boolean =>
  creds.expirationTime !== undefined &&
  now.getTime() + EXPIRY_SKEW_MS >= creds.expirationTime.getTime()

export const wranglerConfigPaths = (env: {
  home: string
  platform: string
  xdgConfigHome: string | undefined
}): ReadonlyArray<string> => {
  const xdg = env.xdgConfigHome ?? `${env.home}/.config`
  const paths = [
    `${env.home}/.wrangler/config/default.toml`,
    `${xdg}/.wrangler/config/default.toml`,
  ]
  if (env.platform === "darwin")
    paths.push(`${env.home}/Library/Preferences/.wrangler/config/default.toml`)
  return paths
}

// ── Service ─────────────────────────────────────────────────────────

export interface Credential {
  readonly token: Redacted.Redacted<string>
  readonly source: "env" | "wrangler" | "forge"
}

export class CloudflareAuth extends Context.Service<
  CloudflareAuth,
  {
    /** Resolve a bearer token, refreshing wrangler's OAuth token if needed. */
    readonly credential: Effect.Effect<Credential, AuthError>
  }
>()("kvwn/CloudflareAuth") {}

export interface AuthEnv {
  readonly apiToken: string | undefined
  readonly home: string
  readonly platform: string
  readonly xdgConfigHome: string | undefined
}

export const authEnvFromProcess = (): AuthEnv => ({
  apiToken: process.env.CLOUDFLARE_API_TOKEN,
  home: process.env.HOME ?? "",
  platform: process.platform,
  xdgConfigHome: process.env.XDG_CONFIG_HOME,
})

interface RefreshResponse {
  access_token: string
  refresh_token?: string
  expires_in?: number
  scope?: string
}

const refreshOAuth = (creds: WranglerCredentials) =>
  Effect.gen(function* () {
    if (!creds.refreshToken) {
      return yield* new AuthError({
        message: "wrangler OAuth token is expired and has no refresh token",
        hint: "run `wrangler login`",
      })
    }
    const client = yield* HttpClient.HttpClient
    const response = yield* client
      .execute(
        HttpClientRequest.post(WRANGLER_TOKEN_URL).pipe(
          // bodyUrlParams sets the form content type itself. Setting the header separately and
          // then calling bodyText does NOT work: bodyText without a content type overwrites the
          // header with text/plain, and Cloudflare answers "the POST body can not be empty".
          HttpClientRequest.bodyUrlParams(
            UrlParams.fromInput({
              grant_type: "refresh_token",
              refresh_token: creds.refreshToken,
              client_id: WRANGLER_CLIENT_ID,
            }),
          ),
        ),
      )
      .pipe(
        Effect.mapError(
          (e) =>
            new AuthError({
              message: `token refresh failed: ${e.message}`,
              hint: "run `wrangler login`",
            }),
        ),
      )
    if (response.status !== 200) {
      const detail = yield* response.text.pipe(Effect.orElseSucceed(() => ""))
      return yield* new AuthError({
        message: `token refresh returned HTTP ${response.status}${detail ? `: ${detail.slice(0, 300)}` : ""}`,
        hint: "run `wrangler login`",
      })
    }
    const json = (yield* response.json.pipe(
      Effect.mapError(
        () =>
          new AuthError({
            message: "token refresh returned invalid JSON",
            hint: "run `wrangler login`",
          }),
      ),
    )) as unknown as RefreshResponse
    const next: WranglerCredentials = {
      oauthToken: json.access_token,
      refreshToken: json.refresh_token ?? creds.refreshToken,
      expirationTime: json.expires_in ? new Date(Date.now() + json.expires_in * 1000) : undefined,
      scopes: json.scope ? json.scope.split(" ") : creds.scopes,
    }
    return next
  })

/** Live auth: env token → wrangler OAuth (refreshing) → forge secret. */
export const layerCloudflareAuth = (env: AuthEnv = authEnvFromProcess()) =>
  Layer.effect(
    CloudflareAuth,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const client = yield* HttpClient.HttpClient

      const fromEnv = (): Credential | undefined =>
        env.apiToken ? { token: Redacted.make(env.apiToken), source: "env" } : undefined

      const fromWrangler = Effect.gen(function* () {
        for (const path of wranglerConfigPaths(env)) {
          const exists = yield* fs.exists(path).pipe(Effect.orElseSucceed(() => false))
          if (!exists) continue
          const text = yield* fs.readFileString(path).pipe(Effect.orElseSucceed(() => ""))
          const parsed = parseWranglerConfig(text)
          if (Option.isNone(parsed)) continue
          let creds = parsed.value
          if (isExpired(creds, new Date())) {
            const refreshed = yield* refreshOAuth(creds).pipe(
              Effect.provideService(HttpClient.HttpClient, client),
              Effect.result,
            )
            if (refreshed._tag === "Success") {
              creds = refreshed.success
              yield* fs.writeFileString(path, serializeWranglerConfig(creds)).pipe(Effect.ignore)
            } else {
              // Another wrangler/kvwn process may have rotated the refresh token first: re-read.
              const again = parseWranglerConfig(
                yield* fs.readFileString(path).pipe(Effect.orElseSucceed(() => "")),
              )
              if (Option.isSome(again) && !isExpired(again.value, new Date())) {
                creds = again.value
              } else {
                // Surface the original refresh failure without a second exchange.
                return yield* Effect.fail(refreshed.failure)
              }
            }
          }
          return { token: Redacted.make(creds.oauthToken), source: "wrangler" } satisfies Credential
        }
        return undefined
      })

      const credential: Effect.Effect<Credential, AuthError> = Effect.gen(function* () {
        const envCred = fromEnv()
        if (envCred) return envCred
        const wr = yield* fromWrangler
        if (wr) return wr
        return yield* new AuthError({
          message: "no Cloudflare credential found",
          hint: "set CLOUDFLARE_API_TOKEN or run `wrangler login`",
        })
      })

      return { credential: yield* Effect.cached(credential) }
    }),
  )
