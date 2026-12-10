/**
 * Assembly and grouping checked against sanitized Workers Logs error rows.
 *
 * The API splits an exception across two rows: the invocation summary (`cf-worker-event`,
 * level `error`) whose `$metadata.error` is the *request line*, and the log row (`cf-worker`)
 * whose `$metadata.error` is the message and whose `source.exception` carries the name and stack.
 */
import { describe, expect, it } from "vitest"
import { assembleInvocations, type EventRow } from "../src/cloudflare/telemetry.ts"
import { loadFixture } from "./helpers.ts"

const sanitized = async () => {
  const f = (await loadFixture("telemetry-errors.sanitized")) as {
    body: { result: { events: { events: ReadonlyArray<EventRow> } } }
  }
  return f.body.result.events.events
}

describe("sanitized error rows", () => {
  it("takes the exception name from source.exception, not from $metadata.error", async () => {
    const invocations = assembleInvocations(await sanitized(), "example-error-probe")
    const failed = invocations.find((i) => i.outcome === "exception")
    expect(failed, "fixture should carry a failing invocation").toBeDefined()
    const ex = failed?.exceptions[0]
    expect(ex, "the failing invocation should carry its exception").toBeDefined()
    // $metadata.error is only the message; the real name lives in source.exception.name.
    expect(ex?.name).toBe("TypeError")
    expect(ex?.message).toBe("Cannot read properties of undefined (reading 'total')")
    expect(ex?.frames[0]).toMatchObject({ fn: "inner", file: "index.js", line: 8, column: 18 })
  })

  it("never turns an invocation summary's request line into an exception", async () => {
    const invocations = assembleInvocations(await sanitized(), "example-error-probe")
    const messages = invocations.flatMap((i) => i.exceptions.map((e) => e.message))
    // `$metadata.error` on the cf-worker-event row is "GET https://…/boom".
    expect(messages.some((m) => m.startsWith("GET http"))).toBe(false)
  })

  it("keeps a D1-style custom error name", async () => {
    const rows = await sanitized()
    const d1 = rows.filter((r) => {
      const src = r.source as { exception?: { name?: string } } | undefined
      return src?.exception?.name === "D1Error"
    })
    if (d1.length === 0) return // only present when the /d1 route was exercised
    const inv = assembleInvocations(rows, "example-error-probe")
    expect(inv.flatMap((i) => i.exceptions).some((e) => e.name === "D1Error")).toBe(true)
  })
})
