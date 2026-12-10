import { describe, expect, it } from "vitest"
import { parseTraceMessage, traceMessageToInvocation } from "../src/model/trace.ts"
import { loadFixture } from "./helpers.ts"

interface TailFixture {
  cases: Record<string, { message: unknown }>
}

const fixture = (await loadFixture("tail-messages")).body as TailFixture
const msg = (name: string): unknown => {
  const c = fixture.cases[name]
  if (!c) throw new Error(`no tail fixture case ${name}`)
  return c.message
}

describe("parseTraceMessage", () => {
  it("accepts JSON text or an already-parsed object", () => {
    const fromText = parseTraceMessage(JSON.stringify(msg("fetch-ok")))
    const fromObject = parseTraceMessage(msg("fetch-ok"))
    expect(fromText?._tag).toBe("event")
    expect(fromObject?._tag).toBe("event")
  })

  it("classifies overload / overload-stop frames as info", () => {
    expect(parseTraceMessage(msg("overload"))).toEqual({
      _tag: "info",
      type: "overload",
      message: "Tail is overloaded; some events dropped",
    })
    expect(parseTraceMessage(msg("overload-stop"))?._tag).toBe("info")
  })

  it("returns undefined for malformed input without throwing", () => {
    expect(parseTraceMessage("{not json")).toBeUndefined()
    expect(parseTraceMessage(null)).toBeUndefined()
    expect(parseTraceMessage(42)).toBeUndefined()
    expect(parseTraceMessage([])).toBeUndefined()
    expect(parseTraceMessage(msg("malformed"))).toBeUndefined()
  })
})

describe("traceMessageToInvocation", () => {
  it("maps an example fetch frame with a response status", () => {
    const inv = traceMessageToInvocation("demo-shop", msg("fetch-ok"))
    expect(inv).toBeDefined()
    expect(inv).toMatchObject({
      requestId: "0000000000000028",
      timestamp: "2026-01-01T00:00:00.000Z",
      worker: "demo-shop",
      versionId: "a110100e-0000-4000-8000-000000000001",
      trigger: { type: "fetch", method: "GET", url: "https://demo-shop.example.com/", path: "/" },
      outcome: "ok",
      status: 200,
      colo: "YYZ",
      durationMs: 1877,
      wallTimeMs: 1877,
      cpuTimeMs: 1267,
      source: "tail",
      exceptions: [],
    })
    expect(inv?.logs).toHaveLength(1)
    expect(inv?.logs[0]).toMatchObject({ level: "log", timestamp: "2026-01-01T00:00:01.549Z" })
    expect(inv?.logs[0]?.message).toHaveLength(1)
    expect(typeof inv?.logs[0]?.message[0]).toBe("string")
  })

  it("keeps a 404 as outcome ok with status 404", () => {
    const inv = traceMessageToInvocation("demo-shop", msg("fetch-404"))
    expect(inv).toMatchObject({
      outcome: "ok",
      status: 404,
      trigger: { type: "fetch", path: "/not-found" },
    })
  })

  it("maps a fetch frame with an exception and stack into frames", () => {
    const inv = traceMessageToInvocation("demo-shop", msg("fetch-exception"))
    expect(inv).toMatchObject({
      requestId: "0000000000000026-YYZ",
      outcome: "exception",
      status: undefined,
      trigger: { type: "fetch", method: "POST", path: "/api/checkout" },
    })
    expect(inv?.exceptions).toHaveLength(1)
    const ex = inv?.exceptions[0]
    expect(ex?.name).toBe("TypeError")
    expect(ex?.message).toBe('Cannot read properties of undefined (reading "id")')
    expect(ex?.frames[0]).toMatchObject({
      fn: "handleCheckout",
      file: "worker.js",
      line: 12,
      column: 34,
      resolved: false,
    })
    // logs keep their levels; the error-level console line stays a log (the exception is separate)
    expect(inv?.logs.map((l) => l.level)).toEqual(["info", "error"])
    expect(inv?.logs[0]?.message).toEqual(["checkout start", { cart: "c_1" }])
  })

  it("maps an example scheduled (cron) frame with a synthetic request id", () => {
    const inv = traceMessageToInvocation("example-cron", msg("scheduled"))
    expect(inv).toMatchObject({
      worker: "example-cron",
      trigger: { type: "scheduled", cron: "* * * * *" },
      outcome: "ok",
      status: undefined,
      colo: undefined,
    })
    expect(inv?.requestId).toMatch(/^tail-/)
  })

  it("maps queue, rpc and alarm frames", () => {
    expect(traceMessageToInvocation("nextjs", msg("queue"))?.trigger).toEqual({
      type: "queue",
      queue: "jobs",
    })
    expect(traceMessageToInvocation("demo-shop", msg("queue"))?.worker).toBe("nextjs")
    expect(traceMessageToInvocation("demo-shop", msg("rpc"))?.trigger).toEqual({
      type: "rpc",
      rpcMethod: "getOrder",
    })
    expect(traceMessageToInvocation("demo-shop", msg("alarm"))?.trigger).toEqual({ type: "alarm" })
  })

  it("returns undefined for info frames and malformed input", () => {
    expect(traceMessageToInvocation("demo-shop", msg("overload"))).toBeUndefined()
    expect(traceMessageToInvocation("demo-shop", msg("malformed"))).toBeUndefined()
    expect(traceMessageToInvocation("demo-shop", "garbage")).toBeUndefined()
    expect(traceMessageToInvocation("demo-shop", undefined)).toBeUndefined()
  })

  it("produces distinct synthetic ids for frames without cf-ray at different timestamps", () => {
    const a = traceMessageToInvocation("w", { ...(msg("queue") as object), eventTimestamp: 1 })
    const b = traceMessageToInvocation("w", { ...(msg("queue") as object), eventTimestamp: 2 })
    expect(a?.requestId).not.toBe(b?.requestId)
  })
})
