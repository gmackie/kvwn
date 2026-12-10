import { ingestTarget } from "@kvwn/intake"
import { beforeEach, describe, expect, it } from "vitest"
import { type BatchResult, handleQueue } from "../src/consumer.ts"
import type { StationMessage } from "../src/env.ts"
import { gunzipJson, gzipJson } from "../src/gzip.ts"
import { handleIngest } from "../src/ingest.ts"
import { DEFAULT_LIMITS } from "../src/limits.ts"
import {
  type Harness,
  KEY,
  OTHER_KEY,
  envelope,
  errorEvent,
  fixtureBytes,
  makeHarness,
  makeLimiter,
  post,
} from "./harness.ts"

const NOW = Date.parse("2026-12-07T06:30:00Z")
const HOUR = 3_600_000
const STAGING_KEY = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
const path = (project = 7, key = KEY) => `/api/${project}/envelope/?sentry_key=${key}`

let h: Harness
beforeEach(() => {
  h = makeHarness()
})

/** Send events through the real door, with the door's limits out of the way. */
async function accept(
  events: ReadonlyArray<Record<string, unknown>>,
  now = NOW,
  project = 7,
  key = KEY,
) {
  const env = {
    ...h.env,
    PROJECT_LIMITER: makeLimiter(Infinity),
    ISSUE_LIMITER: makeLimiter(Infinity),
  }
  for (const event of events) {
    const request = post(path(project, key), envelope([["event", event]]))
    const response = await handleIngest(
      request,
      env,
      h.ctx,
      ingestTarget(new URL(request.url).pathname)!,
      now,
    )
    expect(response.status).toBe(200)
  }
  await h.ctx.settle()
}

const consume = (now = NOW): Promise<BatchResult> => handleQueue(h.queue.drain(), h.env, now)

function addStaging(eventsPerDay: number) {
  h.db.raw.exec(`
    INSERT INTO project_environments (project_id, environment, events_per_day)
    VALUES (7, 'staging', ${eventsPerDay});
    INSERT INTO project_environment_keys (public_key, project_id, environment, created_at)
    VALUES ('${STAGING_KEY}', 7, 'staging', 0);
  `)
}

interface IssueRow {
  id: string
  status: string
  title: string
  type: string
  culprit: string
  events: number
  first_seen: number
  last_seen: number
  first_release: string
  last_release: string
  regressions: number
  regressed_at: number | null
  resolved_at: number | null
  raw_window_count: number
  sample_event_id: string
  handled: number
}
const issues = (project = 7) =>
  h.db.rows<IssueRow>("SELECT * FROM issues WHERE project_id = ? ORDER BY first_seen, id", project)
const accepted = (project = 7) =>
  h.db.rows<{ n: number }>(
    "SELECT COALESCE(SUM(quantity), 0) AS n FROM usage_hourly WHERE project_id = ? AND category = 'error' AND outcome = 'accepted'",
    project,
  )[0]!.n

describe("the consumer groups events into issues", () => {
  it("creates one issue for a recorded SDK event and keeps its raw copy", async () => {
    const request = post(path(), fixtureBytes("node-type-error.recorded.envelope"))
    await handleIngest(request, h.env, h.ctx, ingestTarget(new URL(request.url).pathname)!, NOW)
    const batch = h.queue.drain()
    const result = await handleQueue(batch, h.env, NOW)

    expect(result).toMatchObject({ processed: 1, failed: 0, regressions: [], paused: [] })
    expect(result.newIssues).toHaveLength(1)
    expect(batch.acked).toEqual(["m0"])
    const [issue] = issues()
    expect(issue).toMatchObject({
      status: "unresolved",
      title: "TypeError: Cannot read properties of undefined (reading 'price')",
      type: "TypeError",
      culprit: "total (/srv/app/src/checkout.mjs)",
      events: 1,
      first_release: "fixture-app@1.4.2",
      last_release: "fixture-app@1.4.2",
      handled: 1,
    })
    expect(issue!.id).toMatch(/^[0-9a-f]{16}$/)
    expect(result.newIssues[0]).toEqual({ projectId: 7, issueId: issue!.id, title: issue!.title })

    const [stored] = h.db.rows<{
      event_id: string
      issue_id: string
      object_key: string
      bytes: number
    }>("SELECT * FROM events")
    expect(stored!.issue_id).toBe(issue!.id)
    expect(stored!.event_id).toBe(issue!.sample_event_id)
    expect(stored!.object_key).toMatch(
      new RegExp(`^events/7/\\d{4}-\\d{2}-\\d{2}/${stored!.event_id}\\.json\\.gz$`),
    )
    const raw = (await gunzipJson(h.bucket.objects.get(stored!.object_key)!)) as {
      event_id: string
    }
    expect(raw.event_id).toBe(stored!.event_id)
    expect(stored!.bytes).toBe(h.bucket.objects.get(stored!.object_key)!.byteLength)
    expect(h.db.rows("SELECT key, value, events FROM issue_tags ORDER BY key")).toEqual([
      { key: "environment", value: "production", events: 1 },
      { key: "release", value: "fixture-app@1.4.2", events: 1 },
    ])
  })

  it("counts every repeat but keeps only a few raw copies an hour", async () => {
    await accept(
      Array.from({ length: 25 }, (_, i) => errorEvent(`Order ${1000 + i} could not be saved`)),
    )
    const result = await consume()
    expect(result.newIssues).toHaveLength(1)
    const [issue] = issues()
    expect(issue!.events).toBe(25)
    expect(issue!.title).toBe("TypeError: Order 1000 could not be saved")
    expect(h.bucket.objects.size).toBe(DEFAULT_LIMITS.rawPerIssuePerHour)
    expect(h.db.rows("SELECT * FROM events")).toHaveLength(DEFAULT_LIMITS.rawPerIssuePerHour)
    expect(h.db.rows("SELECT events FROM issue_hourly")).toEqual([{ events: 25 }])
    expect(accepted()).toBe(25)

    // Later the same hour: counted, no more raw copies. The next hour: a fresh allowance.
    await accept([errorEvent("Order 77 could not be saved")], NOW + 60_000)
    expect((await consume(NOW + 60_000)).newIssues).toHaveLength(0)
    expect(h.bucket.objects.size).toBe(DEFAULT_LIMITS.rawPerIssuePerHour)
    await accept([errorEvent("Order 78 could not be saved")], NOW + HOUR)
    await consume(NOW + HOUR)
    expect(h.bucket.objects.size).toBe(DEFAULT_LIMITS.rawPerIssuePerHour + 1)
    expect(issues()[0]!.events).toBe(27)
  })

  it("keeps different errors, and different apps, apart", async () => {
    await accept([errorEvent("A failed"), errorEvent("B failed"), errorEvent("A failed", "refund")])
    await accept([errorEvent("A failed")], NOW, 8, OTHER_KEY)
    const result = await consume()
    expect(result.newIssues).toHaveLength(4)
    expect(issues(7)).toHaveLength(3)
    expect(issues(8)).toHaveLength(1)
    // The same error in two apps gets the same id, in each app's own space.
    expect(issues(7).map((i) => i.id)).toContain(issues(8)[0]!.id)
    expect(accepted(7)).toBe(3)
    expect(accepted(8)).toBe(1)
  })

  it("tracks first and last seen and the releases an issue spans", async () => {
    const at = (ms: number, release: string) =>
      errorEvent("Sync failed", "sync", { timestamp: ms / 1000, release })
    await accept([at(NOW - 2 * HOUR, "app@1.0.0")], NOW)
    await consume()
    await accept([at(NOW - 5 * HOUR, "app@0.9.0"), at(NOW - 60_000, "app@1.1.0")], NOW)
    await consume()
    expect(issues()[0]).toMatchObject({
      events: 3,
      first_seen: NOW - 5 * HOUR,
      last_seen: NOW - 60_000,
      first_release: "app@1.0.0",
      last_release: "app@1.1.0",
    })
    expect(h.db.rows("SELECT hour, events FROM issue_hourly ORDER BY hour")).toHaveLength(3)
  })

  it("groups an error across environments and keeps the first and last sightings in each", async () => {
    addStaging(5000)
    h.db.raw.exec("UPDATE projects SET raw_per_issue_per_hour = 1 WHERE id = 7")
    const at = (timestamp: number, environment: string) =>
      errorEvent("Sync failed", "sync", { timestamp: timestamp / 1000, environment })
    await accept([at(NOW - 1000, "production"), at(NOW - 3000, "production")], NOW, 7, STAGING_KEY)
    await accept([at(NOW, "staging")])
    await consume()

    expect(issues()).toHaveLength(1)
    expect(issues()[0]?.events).toBe(3)
    expect(
      h.db.rows(
        "SELECT environment, first_seen, last_seen, events FROM issue_environments ORDER BY environment",
      ),
    ).toEqual([
      { environment: "production", first_seen: NOW, last_seen: NOW, events: 1 },
      { environment: "staging", first_seen: NOW - 3000, last_seen: NOW - 1000, events: 2 },
    ])
    expect(h.db.rows("SELECT environment FROM events ORDER BY environment")).toEqual([
      { environment: "production" },
      { environment: "staging" },
    ])
    const stagingGzip = h.bucket.objects.get(
      h.db.rows<{ object_key: string }>(
        "SELECT object_key FROM events WHERE environment = 'staging'",
      )[0]!.object_key,
    )
    expect(await gunzipJson(stagingGzip!)).toMatchObject({ environment: "staging" })
  })

  it("drains queue messages from before the environment migration", async () => {
    const eventId = "12345678901234567890123456789012"
    await h.queue.send({
      v: 1,
      kind: "event",
      projectId: 7,
      eventId,
      receivedAt: NOW,
      gz: await gzipJson(
        errorEvent("Queued before upgrade", "sync", { event_id: eventId, environment: "staging" }),
      ),
    })
    expect((await consume()).processed).toBe(1)
    expect(h.db.rows("SELECT environment FROM events")).toEqual([{ environment: "production" }])
  })
})

describe("the consumer tracks issue state", () => {
  const resolve = (at: number) =>
    h.db.raw.exec(`UPDATE issues SET status = 'resolved', resolved_at = ${at} WHERE project_id = 7`)

  it("reopens a resolved issue that happens again, once", async () => {
    await accept([errorEvent("Upload failed")])
    await consume()
    resolve(NOW + 1000)

    // An event from before it was resolved (a phone that was offline) does not reopen it.
    await accept(
      [errorEvent("Upload failed", "checkout", { timestamp: (NOW - HOUR) / 1000 })],
      NOW + 2000,
    )
    expect((await consume(NOW + 2000)).regressions).toHaveLength(0)
    expect(issues()[0]).toMatchObject({ status: "resolved", events: 2, regressions: 0 })

    await accept([errorEvent("Upload failed"), errorEvent("Upload failed")], NOW + HOUR)
    const result = await consume(NOW + HOUR)
    expect(result.regressions).toEqual([{ projectId: 7, issueId: issues()[0]!.id }])
    expect(result.newIssues).toHaveLength(0)
    expect(issues()[0]).toMatchObject({
      status: "unresolved",
      events: 4,
      regressions: 1,
      regressed_at: NOW + HOUR,
      resolved_at: null,
    })
  })

  it("leaves an ignored issue ignored, and still counts it", async () => {
    await accept([errorEvent("Noisy warning")])
    await consume()
    h.db.raw.exec("UPDATE issues SET status = 'ignored' WHERE project_id = 7")
    await accept([errorEvent("Noisy warning"), errorEvent("Noisy warning")], NOW + HOUR)
    const result = await consume(NOW + HOUR)
    expect(result.regressions).toHaveLength(0)
    expect(issues()[0]).toMatchObject({ status: "ignored", events: 3 })
  })

  it("lets a second fingerprint point at an existing issue (how merges work)", async () => {
    await accept([errorEvent("First shape")])
    await consume()
    const target = issues()[0]!.id
    await accept([errorEvent("Second shape")])
    await consume()
    const second = issues().find((i) => i.id !== target)!.id
    h.db.raw.exec(`UPDATE fingerprints SET issue_id = '${target}' WHERE issue_id = '${second}'`)
    await accept([errorEvent("Second shape")], NOW + 1000)
    expect((await consume(NOW + 1000)).newIssues).toHaveLength(0)
    expect(issues().find((i) => i.id === target)!.events).toBe(2)
  })
})

describe("the consumer enforces the daily cap", () => {
  it("keeps a staging daily cap and its usage separate from production", async () => {
    addStaging(1)
    h.db.raw.exec("UPDATE projects SET events_per_day = 2 WHERE id = 7")
    await accept([errorEvent("Sync failed"), errorEvent("Sync failed")], NOW, 7, STAGING_KEY)
    await accept([errorEvent("Sync failed")])
    await consume()
    const request = post(path(7, STAGING_KEY), envelope([["event", errorEvent("Sync failed")]]))
    const response = await handleIngest(
      request,
      h.env,
      h.ctx,
      ingestTarget(new URL(request.url).pathname)!,
      NOW + 31_000,
    )
    expect(response.status).toBe(429)
    await h.ctx.settle()
    await accept([errorEvent("Sync failed")], NOW + 31_000)
    await consume(NOW + 31_000)

    expect(
      h.db.rows(
        "SELECT environment, outcome, quantity FROM usage_by_environment WHERE category = 'error' ORDER BY environment, outcome",
      ),
    ).toEqual([
      { environment: "production", outcome: "accepted", quantity: 2 },
      { environment: "staging", outcome: "accepted", quantity: 1 },
      { environment: "staging", outcome: "over_quota", quantity: 2 },
    ])
  })

  it("pauses a project at its cap and counts the rest as over quota", async () => {
    h.db.raw.exec("UPDATE projects SET events_per_day = 12 WHERE id = 7")
    await accept(
      Array.from({ length: 10 }, (_, i) => errorEvent(`failure kind ${"abcdefghij"[i]}`, `fn${i}`)),
    )
    expect((await consume()).paused).toEqual([])
    await accept(
      Array.from({ length: 5 }, (_, i) => errorEvent(`late failure ${"abcde"[i]}`, `late${i}`)),
      NOW + 1000,
    )
    const result = await consume(NOW + 1000)
    expect(result.paused).toEqual([7])
    expect(issues()).toHaveLength(12)
    expect(accepted()).toBe(12)
    expect(h.db.rows("SELECT quantity FROM usage_hourly WHERE outcome = 'over_quota'")).toEqual([
      { quantity: 3 },
    ])
    const midnight = Date.parse("2026-12-08T00:00:00Z")
    expect(h.db.rows("SELECT paused_until FROM projects WHERE id = 7")).toEqual([
      { paused_until: midnight },
    ])
    // The other project is untouched.
    expect(h.db.rows("SELECT paused_until FROM projects WHERE id = 8")).toEqual([
      { paused_until: null },
    ])

    // The next day the count starts again.
    await accept([errorEvent("a new day")], midnight + 60_000)
    expect((await consume(midnight + 60_000)).newIssues).toHaveLength(1)
  })
})

describe("the consumer survives failures", () => {
  it("retries a project's events when the database is down, applying nothing twice", async () => {
    await accept([errorEvent("Flaky"), errorEvent("Flaky")])
    h.db.failBatches = Number.POSITIVE_INFINITY
    const first = h.queue.drain()
    const failed = await handleQueue(first, h.env, NOW)
    expect(failed).toMatchObject({ processed: 0, failed: 2, newIssues: [] })
    expect(first.retried.sort()).toEqual(["m0", "m1"])
    expect(first.acked).toEqual([])
    expect(issues()).toHaveLength(0)

    h.db.failBatches = 0
    const retry = { messages: first.messages.map((m) => ({ ...m, attempts: 2 })) }
    expect(await handleQueue(retry, h.env, NOW)).toMatchObject({ processed: 2, failed: 0 })
    expect(issues()[0]!.events).toBe(2)
  })

  it("recovers within one run from a failure that does not repeat", async () => {
    await accept([errorEvent("Blip"), errorEvent("Blip"), errorEvent("Other blip")])
    h.db.failBatches = 1
    const batch = h.queue.drain()
    const result = await handleQueue(batch, h.env, NOW)
    expect(result).toMatchObject({ processed: 3, failed: 0 })
    expect(result.newIssues).toHaveLength(2)
    expect(batch.retried).toEqual([])
    expect(
      issues()
        .map((i) => i.events)
        .sort((a, b) => a - b),
    ).toEqual([1, 2])
  })

  it("lets the rest of a batch through when one event cannot be written", async () => {
    await accept([errorEvent("Good one"), errorEvent("Bad one"), errorEvent("Good two")])
    h.db.poison = "Bad one"
    const batch = h.queue.drain()
    const result = await handleQueue(batch, h.env, NOW)
    expect(result).toMatchObject({ processed: 2, failed: 1 })
    expect(batch.acked.sort()).toEqual(["m0", "m2"])
    expect(batch.retried).toEqual(["m1"])
    expect(
      issues()
        .map((i) => i.title)
        .sort(),
    ).toEqual(["TypeError: Good one", "TypeError: Good two"])
    expect(result.newIssues.map((i) => i.title).sort()).toEqual([
      "TypeError: Good one",
      "TypeError: Good two",
    ])
  })

  it("repairs a fingerprint that points at an issue which no longer exists", async () => {
    await accept([errorEvent("Comes back")])
    await consume()
    h.db.raw.exec("UPDATE fingerprints SET issue_id = 'ffffffffffffffff' WHERE project_id = 7")
    await accept([errorEvent("Comes back")], NOW + 1000)
    await consume(NOW + 1000)
    await accept([errorEvent("Comes back")], NOW + 2000)
    const third = await consume(NOW + 2000)
    expect(third.newIssues).toEqual([])
    expect(issues()).toHaveLength(1)
    expect(issues()[0]!.events).toBe(3)
    expect(h.db.rows("SELECT issue_id FROM fingerprints")).toEqual([{ issue_id: issues()[0]!.id }])
  })

  it("drops messages it can never read instead of retrying them forever", async () => {
    const acked: string[] = []
    const junk = (id: string, body: unknown) => ({
      id,
      body: body as StationMessage,
      attempts: 1,
      ack: () => void acked.push(id),
      retry: () => undefined,
    })
    const result = await handleQueue(
      {
        messages: [
          junk("a", null),
          junk("b", { v: 2 }),
          junk("c", {
            v: 1,
            kind: "event",
            projectId: 7,
            eventId: "x",
            receivedAt: NOW,
            gz: new Uint8Array([1, 2, 3]),
          }),
        ],
      },
      h.env,
      NOW,
    )
    expect(result).toMatchObject({ processed: 0, failed: 3 })
    expect(acked).toEqual(["a", "b", "c"])
  })

  it("acknowledges events for a project that no longer exists", async () => {
    await accept([errorEvent("Orphan")])
    h.db.raw.exec(
      "DELETE FROM project_keys WHERE project_id = 7; DELETE FROM projects WHERE id = 7",
    )
    const batch = h.queue.drain()
    expect(await handleQueue(batch, h.env, NOW)).toMatchObject({ processed: 0, failed: 0 })
    expect(batch.acked).toEqual(["m0"])
  })
})
