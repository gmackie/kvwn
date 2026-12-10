/**
 * The error contract an embedder relies on: it supplies `hint`, kvwn prints it, and exit codes
 * stay tied to `isAuthError` rather than to whoever answered the request.
 */
import { describe, expect, it } from "vitest"
import {
  authFixHint,
  CLOUDFLARE_TOKEN_FIX,
  CloudflareApiError,
  exitCodeFor,
  WorkerNotFound,
} from "../src/errors.ts"

const apiError = (over: Partial<ConstructorParameters<typeof CloudflareApiError>[0]> = {}) =>
  new CloudflareApiError({
    status: 500,
    message: "boom",
    endpoint: "/workers/scripts",
    ...over,
  })

describe("authFixHint", () => {
  it("prefers the hint the caller attached, so an embedder can name its own fix", () => {
    const e = apiError({ status: 403, hint: "run `forge login`" })
    expect(authFixHint(e)).toBe("run `forge login`")
  })

  it("falls back to the Cloudflare token fix when no hint was supplied", () => {
    expect(authFixHint(apiError({ status: 403 }))).toBe(CLOUDFLARE_TOKEN_FIX)
  })
})

describe("isAuthError", () => {
  it("covers the HTTP statuses and the Cloudflare permission codes", () => {
    expect(apiError({ status: 401 }).isAuthError).toBe(true)
    expect(apiError({ status: 403 }).isAuthError).toBe(true)
    expect(apiError({ status: 400, code: 10000 }).isAuthError).toBe(true)
    expect(apiError({ status: 400, code: 9109 }).isAuthError).toBe(true)
    expect(apiError({ status: 500 }).isAuthError).toBe(false)
  })
})

describe("exitCodeFor", () => {
  it("maps auth to 2, other Cloudflare failures to 3, and user errors to 1", () => {
    expect(exitCodeFor(apiError({ status: 403 }))).toBe(2)
    expect(exitCodeFor(apiError({ status: 500 }))).toBe(3)
    expect(exitCodeFor(new WorkerNotFound({ name: "x", candidates: [] }))).toBe(1)
    expect(exitCodeFor(new Error("unknown"))).toBe(1)
  })
})
