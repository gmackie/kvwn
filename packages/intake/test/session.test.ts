import { describe, expect, it } from "vitest"
import { parseEnvelope } from "../src/envelope.ts"
import {
  HANDLED_ITEMS,
  UNSUPPORTED_CATEGORIES,
  isDroppedItem,
  rateLimitHeader,
} from "../src/ratelimit.ts"
import { aggregateSessionCounts, clientReportCounts, sessionCounts } from "../src/session.ts"
import { DEFAULT_TRIM_LIMITS, trimEvent } from "../src/trim.ts"
import { firstItem, fixtureBytes } from "./helpers.ts"

const HOUR = 3_600_000

function recorded(name: string) {
  const sentAt = Date.parse(String(parseEnvelope(fixtureBytes(name)).header.sent_at))
  return {
    payload: firstItem(name).payload,
    now: sentAt + 1000,
    hour: Math.floor(sentAt / HOUR) * HOUR,
  }
}

describe("session counts", () => {
  it("counts a session once when it starts", () => {
    const { payload, now, hour } = recorded("session-init.recorded.envelope")
    expect(sessionCounts(payload, now)).toEqual([
      {
        hour,
        release: "fixture-app@1.4.2",
        environment: "production",
        started: 1,
        exited: 0,
        errored: 0,
        crashed: 0,
        abnormal: 0,
      },
    ])
  })

  it("counts a crash without counting the session a second time", () => {
    const { payload, now, hour } = recorded("session-crashed.recorded.envelope")
    expect(sessionCounts(payload, now)).toEqual([
      {
        hour,
        release: "fixture-app@1.4.2",
        environment: "production",
        started: 0,
        exited: 0,
        errored: 0,
        crashed: 1,
        abnormal: 0,
      },
    ])
  })

  it("adds up a server's pre-counted buckets by hour", () => {
    const { payload, now } = recorded("sessions-aggregate.recorded.envelope")
    expect(aggregateSessionCounts(payload, now)).toEqual([
      {
        hour: Date.parse("2026-12-07T04:00:00Z"),
        release: "fixture-app@1.4.2",
        environment: "production",
        started: 44,
        exited: 40,
        errored: 3,
        crashed: 1,
        abnormal: 0,
      },
    ])
    const two = aggregateSessionCounts(
      {
        attrs: { release: "r" },
        aggregates: [
          { started: "2026-12-07T04:01:00Z", exited: 2 },
          { started: "2026-12-07T04:59:00Z", crashed: 1 },
          { started: "2026-12-07T05:00:00Z", exited: 5 },
        ],
      },
      Date.parse("2026-12-07T06:00:00Z"),
    )
    expect(two.map((c) => [c.started, c.crashed])).toEqual([
      [3, 1],
      [5, 0],
    ])
  })

  it("ignores updates that change nothing, sessions without a release, and junk", () => {
    const now = Date.parse("2026-12-07T06:00:00Z")
    expect(
      sessionCounts({ status: "ok", init: false, errors: 2, attrs: { release: "r" } }, now),
    ).toEqual([])
    expect(
      sessionCounts(
        {
          status: "exited",
          init: true,
          errors: 1,
          started: "2026-12-07T05:30:00Z",
          attrs: { release: "r" },
        },
        now,
      ),
    ).toEqual([
      {
        hour: Date.parse("2026-12-07T05:00:00Z"),
        release: "r",
        environment: "production",
        started: 1,
        exited: 1,
        errored: 1,
        crashed: 0,
        abnormal: 0,
      },
    ])
    expect(sessionCounts({ status: "crashed", init: true }, now)).toEqual([])
    expect(sessionCounts("nope", now)).toEqual([])
    expect(aggregateSessionCounts({ aggregates: "x", attrs: { release: "r" } }, now)).toEqual([])
  })

  it("reads what an SDK says it dropped itself", () => {
    expect(
      clientReportCounts({
        timestamp: 1,
        discarded_events: [
          { reason: "ratelimit_backoff", category: "error", quantity: 4 },
          { reason: "sample_rate", category: "transaction", quantity: 0 },
          null,
          { reason: 1 },
        ],
      }),
    ).toEqual([{ reason: "ratelimit_backoff", category: "error", quantity: 4 }])
    expect(clientReportCounts({})).toEqual([])
  })
})

describe("rate-limit header", () => {
  it("is in the form Sentry SDKs parse", () => {
    expect(rateLimitHeader([{ seconds: 60, categories: ["error"], reason: "issue_flood" }])).toBe(
      "60:error:project:issue_flood",
    )
    expect(
      rateLimitHeader([
        { seconds: 59.2, categories: ["error"], scope: "key" },
        {
          seconds: 86_400,
          categories: ["transaction", "span"],
          scope: "organization",
          reason: "unsupported",
        },
      ]),
    ).toBe("60:error:key, 86400:transaction;span:organization:unsupported")
    expect(rateLimitHeader([{ seconds: 0, categories: [] }])).toBe("1::project")
  })

  it("never tells an SDK to stop sending something kvwn handles", () => {
    for (const category of ["error", "session", "internal", "transaction"])
      expect(UNSUPPORTED_CATEGORIES).not.toContain(category)
    expect(isDroppedItem("event", true)).toBe(false)
    expect(isDroppedItem("transaction", true)).toBe(true)
    expect(isDroppedItem("transaction", false)).toBe(false)
    expect(isDroppedItem("replay_recording", false)).toBe(true)
    expect(HANDLED_ITEMS.has("client_report")).toBe(true)
  })
})

describe("trimEvent", () => {
  it("keeps the newest breadcrumbs and the frames nearest the error", () => {
    const frames = Array.from({ length: 90 }, (_, i) => ({ function: `f${i}` }))
    const { event, trimmed } = trimEvent({
      breadcrumbs: { values: Array.from({ length: 80 }, (_, i) => ({ message: `b${i}` })) },
      exception: { values: [{ type: "Error", stacktrace: { frames } }] },
      extra: { big: "x".repeat(10_000) },
    })
    const crumbs = event.breadcrumbs as Array<{ message: string }>
    expect(crumbs).toHaveLength(DEFAULT_TRIM_LIMITS.maxBreadcrumbs)
    expect(crumbs.at(-1)!.message).toBe("b79")
    const kept = (
      event.exception as { values: Array<{ stacktrace: { frames: Array<{ function: string }> } }> }
    ).values[0]!.stacktrace.frames
    expect(kept).toHaveLength(DEFAULT_TRIM_LIMITS.maxFrames)
    expect(kept.at(-1)!.function).toBe("f89")
    expect((event.extra as { big: string }).big).toHaveLength(DEFAULT_TRIM_LIMITS.maxString + 1)
    expect([...trimmed].sort()).toEqual(["breadcrumbs", "frames"])
  })

  it("drops whole optional sections, largest-value first, only when still too big", () => {
    const filler = Object.fromEntries(
      Array.from({ length: 40 }, (_, i) => [`k${i}`, "y".repeat(8000)]),
    )
    const { event, trimmed } = trimEvent({
      message: "kept",
      extra: filler,
      breadcrumbs: [{ message: "kept too" }],
      tags: { a: "b" },
    })
    expect(trimmed).toEqual(["extra"])
    expect(event.extra).toBeUndefined()
    expect(event.message).toBe("kept")
    expect(event.breadcrumbs).toEqual([{ message: "kept too" }])
    expect(trimEvent({ message: "small" }).trimmed).toEqual([])
  })
})
