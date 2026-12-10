import { Option } from "effect"
import { describe, expect, it } from "vitest"
import {
  isExpired,
  parseWranglerConfig,
  serializeWranglerConfig,
  wranglerConfigPaths,
} from "../src/auth.ts"

const sample = `oauth_token = "tok_abc"
expiration_time = "2026-09-09T19:26:29.867Z"
refresh_token = "ref_xyz"
scopes = [ "account:read", "workers:write" ]
`

describe("parseWranglerConfig", () => {
  it("extracts oauth token, refresh token, expiry and scopes", () => {
    const creds = Option.getOrThrow(parseWranglerConfig(sample))
    expect(creds.oauthToken).toBe("tok_abc")
    expect(creds.refreshToken).toBe("ref_xyz")
    expect(creds.expirationTime?.toISOString()).toBe("2026-09-09T19:26:29.867Z")
    expect(creds.scopes).toEqual(["account:read", "workers:write"])
  })

  it("returns none when no oauth token present", () => {
    expect(Option.isNone(parseWranglerConfig('api_token = "x"\n'))).toBe(true)
    expect(Option.isNone(parseWranglerConfig("not = [valid"))).toBe(true)
  })
})

describe("isExpired", () => {
  const creds = Option.getOrThrow(parseWranglerConfig(sample))
  it("is expired at or after expiration_time minus skew", () => {
    expect(isExpired(creds, new Date("2026-09-09T19:26:29.867Z"))).toBe(true)
    expect(isExpired(creds, new Date("2026-09-09T19:26:00.000Z"))).toBe(true) // within 60s skew
  })
  it("is valid well before expiration", () => {
    expect(isExpired(creds, new Date("2026-09-09T18:00:00.000Z"))).toBe(false)
  })
  it("treats missing expiration as not expired", () => {
    expect(isExpired({ ...creds, expirationTime: undefined }, new Date())).toBe(false)
  })
})

describe("wranglerConfigPaths", () => {
  it("prefers ~/.wrangler then XDG then macOS legacy", () => {
    const paths = wranglerConfigPaths({ home: "/h", platform: "darwin", xdgConfigHome: undefined })
    expect(paths).toEqual([
      "/h/.wrangler/config/default.toml",
      "/h/.config/.wrangler/config/default.toml",
      "/h/Library/Preferences/.wrangler/config/default.toml",
    ])
  })
  it("honours XDG_CONFIG_HOME on linux", () => {
    const paths = wranglerConfigPaths({ home: "/h", platform: "linux", xdgConfigHome: "/x" })
    expect(paths).toEqual(["/h/.wrangler/config/default.toml", "/x/.wrangler/config/default.toml"])
  })
})

describe("serializeWranglerConfig", () => {
  it("round-trips through parse", () => {
    const creds = Option.getOrThrow(parseWranglerConfig(sample))
    const out = serializeWranglerConfig({ ...creds, oauthToken: "new", refreshToken: "newref" })
    const back = Option.getOrThrow(parseWranglerConfig(out))
    expect(back.oauthToken).toBe("new")
    expect(back.refreshToken).toBe("newref")
    expect(back.scopes).toEqual(creds.scopes)
  })
})

describe("layerCloudflareAuth refresh race", () => {
  it("re-reads the wrangler config when the refresh exchange fails (another process refreshed first)", async () => {
    const { Effect: E, Layer, FileSystem, Redacted } = await import("effect")
    const { HttpClient, HttpClientResponse } = await import("effect/http")
    const { CloudflareAuth, layerCloudflareAuth } = await import("../src/auth.ts")
    const expired = `oauth_token = "old"\nexpiration_time = "2020-01-01T00:00:00.000Z"\nrefresh_token = "r1"\nscopes = []\n`
    const fresh = `oauth_token = "new"\nexpiration_time = "2999-01-01T00:00:00.000Z"\nrefresh_token = "r2"\nscopes = []\n`
    let reads = 0
    const fs = FileSystem.layerNoop({
      exists: () => E.succeed(true),
      readFileString: () => E.succeed(reads++ === 0 ? expired : fresh),
      writeFileString: () => E.void,
    })
    let refreshCalls = 0
    const http = Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        E.sync(() => {
          refreshCalls++
          return HttpClientResponse.fromWeb(
            request,
            new Response('{"error":"invalid_grant"}', { status: 400 }),
          )
        }),
      ),
    )
    const layer = layerCloudflareAuth({
      apiToken: undefined,
      home: "/h",
      platform: "linux",
      xdgConfigHome: undefined,
    }).pipe(Layer.provide(fs), Layer.provide(http))
    const cred = await E.runPromise(
      E.gen(function* () {
        return yield* (yield* CloudflareAuth).credential
      }).pipe(E.provide(layer)),
    )
    expect(Redacted.value(cred.token)).toBe("new")
    expect(refreshCalls).toBe(1)
  })
})

describe("wrangler OAuth refresh", () => {
  it("sends a form body whose content type travels with it", async () => {
    const { Effect: E, Layer, FileSystem, Redacted } = await import("effect")
    const { HttpClient, HttpClientResponse } = await import("effect/http")
    const { CloudflareAuth, layerCloudflareAuth } = await import("../src/auth.ts")

    const expired = `oauth_token = "old"\nexpiration_time = "2020-01-01T00:00:00.000Z"\nrefresh_token = "r1"\nscopes = []\n`
    let written = ""
    const fs = FileSystem.layerNoop({
      exists: () => E.succeed(true),
      readFileString: () => E.succeed(expired),
      writeFileString: (_path: string, content: string) => {
        written = content
        return E.void
      },
    })

    let contentType = ""
    let body = ""
    const http = Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        E.sync(() => {
          contentType = (request.headers as Record<string, string>)["content-type"] ?? ""
          const b = request.body as { _tag: string; body?: Uint8Array }
          body = b._tag === "Uint8Array" && b.body ? new TextDecoder().decode(b.body) : ""
          return HttpClientResponse.fromWeb(
            request,
            new Response(JSON.stringify({ access_token: "new-token", expires_in: 3600 }), {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
          )
        }),
      ),
    )

    const cred = await E.runPromise(
      E.gen(function* () {
        return yield* (yield* CloudflareAuth).credential
      }).pipe(
        E.provide(
          layerCloudflareAuth({
            apiToken: undefined,
            home: "/h",
            platform: "linux",
            xdgConfigHome: undefined,
          }).pipe(Layer.provide(fs), Layer.provide(http)),
        ),
      ),
    )

    // The bug this pins: setting the header and then calling bodyText without a content type
    // overwrites it with text/plain, and Cloudflare rejects the request as an empty body.
    expect(contentType).toContain("application/x-www-form-urlencoded")
    expect(body).toContain("grant_type=refresh_token")
    expect(body).toContain("refresh_token=r1")
    expect(Redacted.value(cred.token)).toBe("new-token")
    expect(written).toContain("new-token")
  })
})
