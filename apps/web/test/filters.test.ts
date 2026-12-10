import type { Invocation } from "@kvwn/core/api/schema"
import { describe, expect, it } from "vitest"
import {
  bundleRequest,
  cliFilter,
  DEFAULT_FILTERS,
  errorsQuery,
  filtersFromSearch,
  filtersToQuery,
  filtersToSearch,
} from "../src/lib/filters.ts"

const inv: Invocation = {
  requestId: "req-1",
  timestamp: "2026-09-09T11:00:00.000Z",
  worker: "demo-shop",
  trigger: { type: "fetch", method: "GET", path: "/api/a" },
  outcome: "ok",
  logs: [],
  exceptions: [],
  source: "observability",
}

describe("filtersToQuery", () => {
  it("maps a preset range and status onto the API query string", () => {
    expect(filtersToQuery({ ...DEFAULT_FILTERS, range: "15m", status: "5xx" }, 50)).toEqual({
      since: "15m",
      status: "5xx",
      path: undefined,
      search: undefined,
      requestId: undefined,
      limit: 50,
    })
  })

  it("drops status=any and blank text filters, trims the rest", () => {
    const q = filtersToQuery({
      ...DEFAULT_FILTERS,
      status: "any",
      path: " /api/* ",
      search: "",
      requestId: "abc ",
    })
    expect(q.status).toBeUndefined()
    expect(q.path).toBe("/api/*")
    expect(q.search).toBeUndefined()
    expect(q.requestId).toBe("abc")
  })

  it("uses ISO since/until for a custom range", () => {
    const q = filtersToQuery({
      ...DEFAULT_FILTERS,
      range: "custom",
      since: "2026-09-09T10:00:00Z",
      until: "2026-09-09T11:00:00Z",
    })
    expect(q.since).toBe("2026-09-09T10:00:00Z")
    expect(q.until).toBe("2026-09-09T11:00:00Z")
    expect(errorsQuery({ ...DEFAULT_FILTERS, range: "6h" }, 5)).toEqual({ since: "6h", top: 5 })
  })
})

describe("URL round trip", () => {
  it("writes only non-default fields and reads them back", () => {
    const f = { ...DEFAULT_FILTERS, range: "24h" as const, status: "error" as const, path: "/x" }
    const search = filtersToSearch(f)
    expect(search.toString()).toBe("range=24h&status=error&path=%2Fx")
    expect(filtersFromSearch(search)).toEqual(f)
    expect(filtersFromSearch(new URLSearchParams("range=bogus&status=teapot"))).toEqual(
      DEFAULT_FILTERS,
    )
  })
})

describe("bundleRequest", () => {
  it("builds the POST body from the filters plus limit/top", () => {
    expect(
      bundleRequest(
        { ...DEFAULT_FILTERS, range: "6h", status: "error", path: "/api/checkout" },
        {
          limit: 200,
          top: 10,
        },
      ),
    ).toEqual({ since: "6h", status: "error", path: "/api/checkout", limit: 200, top: 10 })
    expect(bundleRequest(DEFAULT_FILTERS)).toEqual({ since: "1h" })
  })
})

describe("cliFilter", () => {
  it("pins a one-minute window around the invocation and its request id", () => {
    expect(cliFilter("demo-shop", inv)).toBe(
      "kvwn logs demo-shop --since 2026-09-09T10:59:00.000Z --until 2026-09-09T11:01:00.000Z --request-id req-1",
    )
  })
})
