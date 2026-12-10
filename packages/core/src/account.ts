import { Effect, Layer, Redacted, Schema } from "effect"
import { HttpClient, HttpClientRequest } from "effect/http"
import { CloudflareAuth } from "./auth.ts"
import { CLOUDFLARE_API_BASE, layerCloudflareApi } from "./cloudflare/api.ts"
import { KvwnConfigStore } from "./config.ts"
import { AuthError } from "./errors.ts"

const AccountsWire = Schema.Struct({
  success: Schema.Boolean,
  result: Schema.optional(
    Schema.NullOr(Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String }))),
  ),
})

/**
 * Resolve the account id: explicit flag → CLOUDFLARE_ACCOUNT_ID → ~/.kvwn/config.json →
 * the single account visible to the credential (saved for next time).
 */
export const resolveAccountId = (
  explicit: string | undefined,
  envAccount = process.env.CLOUDFLARE_ACCOUNT_ID,
) =>
  Effect.gen(function* () {
    if (explicit) return explicit
    if (envAccount) return envAccount
    const store = yield* KvwnConfigStore
    const cfg = yield* store.load
    if (cfg.accountId) return cfg.accountId
    const auth = yield* CloudflareAuth
    const cred = yield* auth.credential
    const http = yield* HttpClient.HttpClient
    const response = yield* http
      .execute(
        HttpClientRequest.get(`${CLOUDFLARE_API_BASE}/accounts?per_page=50`).pipe(
          HttpClientRequest.bearerToken(Redacted.value(cred.token)),
        ),
      )
      .pipe(
        Effect.mapError(
          (e) =>
            new AuthError({
              message: `could not list accounts: ${e.message}`,
              hint: "check network / token",
            }),
        ),
      )
    const json = yield* response.json.pipe(
      Effect.mapError(
        () => new AuthError({ message: "accounts response was not JSON", hint: "check token" }),
      ),
    )
    const decoded = Schema.decodeUnknownResult(AccountsWire)(json)
    const accounts = decoded._tag === "Success" ? (decoded.success.result ?? []) : []
    if (accounts.length === 1) {
      const id = accounts[0]!.id
      yield* store.update((c) => ({ ...c, accountId: id }))
      return id
    }
    if (accounts.length === 0) {
      return yield* new AuthError({
        message: "credential cannot see any accounts",
        hint: "set CLOUDFLARE_ACCOUNT_ID or run `wrangler login`",
      })
    }
    return yield* new AuthError({
      message: `credential can see ${accounts.length} accounts: ${accounts.map((a) => `${a.name} (${a.id})`).join(", ")}`,
      hint: "pass --account <id> or set CLOUDFLARE_ACCOUNT_ID",
    })
  })

/** CloudflareApi layer whose account id is resolved lazily from flags/env/config/API. */
export const layerCloudflareApiResolved = (explicitAccount: string | undefined) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const accountId = yield* resolveAccountId(explicitAccount)
      return layerCloudflareApi({ accountId })
    }),
  )
