/**
 * Assembly checked against sanitized Workers Logs rows.
 */
import { Effect, Layer } from "effect"
import { describe, expect, it } from "vitest"
import {
  assembleInvocations,
  type EventRow,
  layerTelemetry,
  Telemetry,
} from "../src/cloudflare/telemetry.ts"
import { fixtureLayer, loadFixture } from "./helpers.ts"

const sanitized = async () => {
  const fixture = (await loadFixture("telemetry-events.sanitized")) as {
    body: { result: { events: { events: ReadonlyArray<EventRow> } } }
  }
  return fixture.body.result.events.events
}

describe("sanitized telemetry rows", () => {
  it("treats a `cf-worker` row as a log line, not as an invocation summary", async () => {
    const rows = await sanitized()
    const logRow = rows.find((r) => r.$metadata.type === "cf-worker")
    expect(logRow, "fixture should carry a log row").toBeDefined()
    // The real API labels log rows `cf-worker`; only invocation summaries are `cf-worker-event`.
    expect(logRow?.$workers).toBeTruthy()
    expect(logRow?.$workers?.outcome).toBeUndefined()

    const invocations = assembleInvocations(rows, "demo-shop")
    const withLog = invocations.find((i) => i.requestId === logRow?.$metadata.requestId)
    expect(withLog?.logs.length).toBeGreaterThan(0)
    expect(withLog?.outcome).toBe("ok")
    expect(withLog?.status).toBe(200)
    expect(withLog?.trigger).toMatchObject({ type: "fetch", method: "GET" })
  })

  it("reads timings, version and path from the invocation summary", async () => {
    const invocations = assembleInvocations(await sanitized(), "demo-shop")
    const inv = invocations.find((i) => i.wallTimeMs !== undefined)
    expect(inv?.versionId).toMatch(/^[0-9a-f-]{36}$/)
    expect(inv?.cpuTimeMs).toBeGreaterThanOrEqual(0)
    expect(inv?.trigger.path ?? inv?.trigger.url).toBeTruthy()
  })

  it("asks for log rows by excluding invocation summaries, not by guessing their type name", async () => {
    const bodies: Array<{ queryId: string; filters: unknown }> = []
    const events = await loadFixture("telemetry-events.sanitized")
    const route = (raw: string) => {
      const q = JSON.parse(raw) as {
        queryId: string
        parameters: { filters?: ReadonlyArray<Record<string, unknown>> }
      }
      bodies.push({ queryId: q.queryId, filters: q.parameters.filters })
      return q.queryId === "kvwn-events"
        ? events
        : { body: { success: true, errors: [], result: { events: { events: [] } } } }
    }
    await Effect.runPromise(
      Effect.gen(function* () {
        return yield* (yield* Telemetry).events({
          worker: "demo-shop",
          from: 1,
          to: 2,
          status: "error",
        })
      }).pipe(
        Effect.provide(
          layerTelemetry.pipe(
            Layer.provide(fixtureLayer({ "POST /workers/observability/telemetry/query": route })),
          ),
        ),
      ),
    )
    const logQuery = bodies.find((b) => b.queryId === "kvwn-events-logs")
    if (!logQuery) throw new Error("a filtered query must go back for its log rows")
    const typeFilter = (logQuery.filters as ReadonlyArray<Record<string, unknown>>).find(
      (f) => f.key === "$metadata.type",
    )
    // `cf-worker-log` does not exist; real log rows are `cf-worker`. Exclude summaries instead.
    expect(typeFilter).toMatchObject({ operation: "neq", value: "cf-worker-event" })
  })
})
