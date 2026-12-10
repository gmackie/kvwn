import { gzipSync } from "node:zlib"
import { ingestTarget } from "@kvwn/intake"
import { beforeEach, describe, expect, it } from "vitest"
import type { EventMessage } from "../src/env.ts"
import { gunzipJson } from "../src/gzip.ts"
import worker from "../src/index.ts"
import { handleIngest } from "../src/ingest.ts"
import { flushUsage, timing } from "../src/usage.ts"
import {
  type Harness,
  KEY,
  OTHER_KEY,
  envelope,
  errorEvent,
  fixtureBytes,
  makeHarness,
  post,
} from "./harness.ts"

const NOW = Date.parse("2026-12-07T06:30:00Z")
const path = (project = 7, key = KEY) =>
  `/api/${project}/envelope/?sentry_version=7&sentry_key=${key}`

let h: Harness
beforeEach(() => {
  h = makeHarness()
})

async function send(request: Request, now = NOW): Promise<Response> {
  const target = ingestTarget(new URL(request.url).pathname)
  if (!target) throw new Error("not an ingest path")
  const response = await handleIngest(request, h.env, h.ctx, target, now)
  await h.ctx.settle()
  return response
}

const usage = async () => {
  await flushUsage(h.db, NOW, true)
  return h.db.rows<{ project_id: number; category: string; outcome: string; quantity: number }>(
    "SELECT project_id, category, outcome, quantity FROM usage_hourly ORDER BY project_id, category, outcome",
  )
}

describe("ingest accepts", () => {
  it("queues a recorded SDK event, scrubbed, and answers with its id", async () => {
    const response = await send(post(path(), fixtureBytes("node-private-data.recorded.envelope")))
    expect(response.status).toBe(200)
    expect(response.headers.get("access-control-allow-origin")).toBe("*")
    const { id } = (await response.json()) as { id: string }

    expect(h.queue.sent).toHaveLength(1)
    const message = h.queue.sent[0] as EventMessage
    expect(message).toMatchObject({
      v: 1,
      kind: "event",
      projectId: 7,
      eventId: id,
      receivedAt: NOW,
    })
    const queued = JSON.stringify(await gunzipJson(message.gz))
    for (const secret of [
      "203.0.113.42",
      "pat@example.com",
      "sid=abc123",
      "4242424242424242",
      "hunter2",
      "sk_live_",
      "abc.def.ghi",
    ]) {
      expect(queued, secret).not.toContain(secret)
    }
    expect(queued).toContain(`"event_id":"${id}"`)
    expect(queued).toContain('"id":"user-123"')
    // Nothing is written to the database for an accepted event until the consumer runs.
    expect(h.db.rows("SELECT * FROM usage_hourly")).toHaveLength(0)
  })

  it("accepts gzip, the auth header, and the legacy store endpoint", async () => {
    const zipped = new Uint8Array(gzipSync(fixtureBytes("node-type-error.recorded.envelope")))
    expect((await send(post(path(), zipped, { "content-encoding": "gzip" }))).status).toBe(200)
    const auth = {
      "x-sentry-auth": `Sentry sentry_version=7, sentry_client=test/1, sentry_key=${KEY}`,
    }
    expect(
      (await send(post("/api/7/envelope/", fixtureBytes("node-message.recorded.envelope"), auth)))
        .status,
    ).toBe(200)
    expect(
      (await send(post("/api/7/store/", JSON.stringify(errorEvent("legacy")), auth))).status,
    ).toBe(200)
    expect(h.queue.sent).toHaveLength(3)
  })

  it("accepts what a real Worker sent, with its SDK named in the query string", async () => {
    const url = `${path()}&sentry_client=sentry.javascript.cloudflare%2F11.14.0`
    const body = fixtureBytes("cloudflare-scheduled-error.recorded.envelope")
    const response = await send(post(url, body, { "content-type": "text/plain;charset=UTF-8" }))
    expect(response.status).toBe(200)
    expect(h.queue.sent).toHaveLength(1)
  })

  it("always tells the SDK to stop sending what kvwn does not keep", async () => {
    const response = await send(post(path(), fixtureBytes("node-type-error.recorded.envelope")))
    const header = response.headers.get("x-sentry-rate-limits") ?? ""
    expect(header).toMatch(/^86400:transaction;replay;profile;attachment;span;/)
    expect(header).toContain(":organization:unsupported")
    expect(header).not.toMatch(/(^|[:;])(error|session|internal)([:;]|$)/)
    h.db.raw.exec("UPDATE projects SET drop_transactions = 0 WHERE id = 8")
    const other = await send(post(path(8, OTHER_KEY), envelope([["event", errorEvent("x")]])))
    expect(other.headers.get("x-sentry-rate-limits")).toMatch(/^86400:replay;/)
  })

  it("adds sessions straight into hourly counts and stores nothing else about them", async () => {
    expect((await send(post(path(), fixtureBytes("session-init.recorded.envelope")))).status).toBe(
      200,
    )
    expect(
      (await send(post(path(), fixtureBytes("session-crashed.recorded.envelope")))).status,
    ).toBe(200)
    expect(
      (await send(post(path(), fixtureBytes("sessions-aggregate.recorded.envelope")))).status,
    ).toBe(200)
    expect(h.queue.sent).toHaveLength(0)
    // Counted without waiting for the next flush, because the request was writing anyway.
    expect(h.db.rows("SELECT category, outcome, quantity FROM usage_hourly")).toEqual([
      { category: "session", outcome: "accepted", quantity: 3 },
    ])
    const rows = h.db.rows<{ started: number; crashed: number; exited: number; errored: number }>(
      "SELECT started, exited, errored, crashed FROM session_hourly WHERE project_id = 7 ORDER BY hour",
    )
    expect(rows).toEqual([
      { started: 44, exited: 40, errored: 3, crashed: 1 },
      { started: 1, exited: 0, errored: 0, crashed: 1 },
    ])
  })

  it("uses the key's environment for sessions", async () => {
    const stagingKey = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    h.db.raw.exec(`
      INSERT INTO project_environments (project_id, environment) VALUES (7, 'staging');
      INSERT INTO project_environment_keys (public_key, project_id, environment, created_at)
      VALUES ('${stagingKey}', 7, 'staging', 0);
    `)
    expect(
      (await send(post(path(7, stagingKey), fixtureBytes("session-init.recorded.envelope"))))
        .status,
    ).toBe(200)
    expect(h.db.rows("SELECT environment FROM session_hourly")).toEqual([
      { environment: "staging" },
    ])
  })

  it.each(["events_per_minute", "issue_events_per_minute"])(
    "isolates the %s limit by environment",
    async (limit) => {
      const stagingKey = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      h.db.raw.exec(`
      UPDATE projects SET ${limit} = 1 WHERE id = 7;
      INSERT INTO project_environments (project_id, environment) VALUES (7, 'staging');
      INSERT INTO project_environment_keys (public_key, project_id, environment, created_at)
      VALUES ('${stagingKey}', 7, 'staging', 0);
    `)
      const failure = envelope([["event", errorEvent("Same failure")]])
      expect((await send(post(path(7, stagingKey), failure))).status).toBe(200)
      expect((await send(post(path(7, stagingKey), failure))).status).toBe(429)
      expect((await send(post(path(), failure))).status).toBe(200)
    },
  )

  it("counts what it drops, by kind, and what the SDK says it dropped itself", async () => {
    const body = envelope([
      ["transaction", { type: "transaction", spans: [] }],
      ["replay_event", {}],
      ["attachment", "bytes"],
      [
        "client_report",
        { discarded_events: [{ reason: "ratelimit_backoff", category: "error", quantity: 4 }] },
      ],
      ["event", "this is not an event object"],
    ])
    expect((await send(post(path(), body))).status).toBe(200)
    expect(h.queue.sent).toHaveLength(0)
    expect(await usage()).toEqual([
      { project_id: 7, category: "attachment", outcome: "unsupported", quantity: 1 },
      { project_id: 7, category: "error", outcome: "client:ratelimit_backoff", quantity: 4 },
      { project_id: 7, category: "error", outcome: "invalid", quantity: 1 },
      { project_id: 7, category: "replay", outcome: "unsupported", quantity: 1 },
      { project_id: 7, category: "transaction", outcome: "unsupported", quantity: 1 },
    ])
  })
})

describe("ingest refuses", () => {
  it("requests without a valid key for the project", async () => {
    const body = fixtureBytes("node-type-error.recorded.envelope")
    expect((await send(post("/api/7/envelope/", body))).status).toBe(401)
    expect((await send(post(path(7, "0000000000000000"), body))).status).toBe(403)
    expect((await send(post(path(8, KEY), body))).status).toBe(403)
    expect((await send(post(path(9, KEY), body))).status).toBe(403)
    h.db.raw.exec(`UPDATE project_keys SET active = 0 WHERE public_key = '${OTHER_KEY}'`)
    const revoked = await send(post(path(8, OTHER_KEY), body))
    expect(revoked.status).toBe(403)
    expect(revoked.headers.get("x-sentry-error")).toMatch(/not valid/)
    expect(h.queue.sent).toHaveLength(0)
  })

  it("a bad key before it reads the body, and a tunnelled envelope by the key inside it", async () => {
    // Not an envelope at all: a wrong key is refused first, a right key gets as far as parsing.
    expect((await send(post(path(7, "0000000000000000"), "not an envelope"))).status).toBe(403)
    expect((await send(post(path(), "not an envelope"))).status).toBe(400)
    const tunnelled = (key: string) =>
      envelope([["event", errorEvent("via the app's own server")]], {
        dsn: `https://${key}@station.invalid/7`,
      })
    expect((await send(post("/api/7/envelope/", tunnelled(KEY)))).status).toBe(200)
    expect((await send(post("/api/7/envelope/", tunnelled(OTHER_KEY)))).status).toBe(403)
    // A body that says it is too big is refused on its header, after the key and before reading.
    const huge = { "content-length": "2000000" }
    expect((await send(post(path(7, "0000000000000000"), new Uint8Array(10), huge))).status).toBe(
      403,
    )
    expect((await send(post(path(), new Uint8Array(10), huge))).status).toBe(413)
  })

  it("browsers on an origin the key does not allow", async () => {
    h.db.raw.exec(
      `UPDATE project_keys SET allowed_origins = '["https://app.example.com"]' WHERE public_key = '${KEY}'`,
    )
    const body = fixtureBytes("node-type-error.recorded.envelope")
    expect((await send(post(path(), body, { origin: "https://evil.example" }))).status).toBe(403)
    expect((await send(post(path(), body, { origin: "https://app.example.com" }))).status).toBe(200)
    // Phones and servers send no Origin header at all.
    expect((await send(post(path(), body))).status).toBe(200)
  })

  it("bodies that are too big, malformed, or in an encoding it cannot read", async () => {
    expect((await send(post(path(), new Uint8Array(1_000_001)))).status).toBe(413)
    expect((await send(post(path(), "not an envelope"))).status).toBe(400)
    expect((await send(post(path(), "{}", { "content-encoding": "br" }))).status).toBe(415)
    expect((await send(post(path(), "nope", { "content-encoding": "gzip" }))).status).toBe(400)
    const get = new Request(`https://station.invalid${path()}`)
    expect((await send(get)).status).toBe(405)
  })

  it("answers a browser's preflight", async () => {
    const response = await send(
      new Request(`https://station.invalid${path()}`, { method: "OPTIONS" }),
    )
    expect(response.status).toBe(204)
    expect(response.headers.get("access-control-allow-headers")).toContain("x-sentry-auth")
  })
})

describe("ingest limits", () => {
  const same = () =>
    post(
      path(),
      envelope([["event", errorEvent("Cannot read properties of undefined (reading 'price')")]]),
    )

  it("stops a repeating error after 30 a minute and tells the SDK to back off", async () => {
    const statuses: number[] = []
    let last: Response | undefined
    for (let i = 0; i < 40; i++) {
      last = await send(same())
      statuses.push(last.status)
    }
    expect(statuses.filter((s) => s === 200)).toHaveLength(30)
    expect(statuses.slice(30)).toEqual(Array.from({ length: 10 }, () => 429))
    expect(h.queue.sent).toHaveLength(30)
    expect(last!.headers.get("retry-after")).toBe("60")
    expect(last!.headers.get("x-sentry-rate-limits")).toMatch(
      /^60:error:project:rate_limited, 86400:/,
    )

    // A different error from the same app still gets through, and so does another app.
    expect(
      (await send(post(path(), envelope([["event", errorEvent("Something else broke")]])))).status,
    ).toBe(200)
    expect(
      (
        await send(
          post(
            path(8, OTHER_KEY),
            envelope([
              ["event", errorEvent("Cannot read properties of undefined (reading 'price')")],
            ]),
          ),
        )
      ).status,
    ).toBe(200)
    expect(await usage()).toEqual([
      { project_id: 7, category: "error", outcome: "rate_limited", quantity: 10 },
    ])
  })

  it("records the refusals of a flood that stops, with one write for the whole burst", async () => {
    // Hold the scheduled write until the burst is over, as the real five seconds would.
    let release: () => void = () => undefined
    timing.wait = () => new Promise((resolve) => (release = resolve))
    let batches = 0
    const batch = h.db.batch.bind(h.db)
    h.db.batch = (statements) => {
      batches += 1
      return batch(statements)
    }
    const target = ingestTarget("/api/7/envelope/")!
    for (let i = 0; i < 40; i++) await handleIngest(same(), h.env, h.ctx, target, NOW + i)
    expect(batches).toBe(0)
    expect(h.db.rows("SELECT * FROM usage_hourly")).toEqual([])

    // No further request arrives. The one scheduled write still happens.
    release()
    await h.ctx.settle()
    expect(batches).toBe(1)
    expect(h.db.rows("SELECT category, outcome, quantity FROM usage_hourly")).toEqual([
      { category: "error", outcome: "rate_limited", quantity: 10 },
    ])

    // And a later refusal schedules a write of its own.
    await handleIngest(same(), h.env, h.ctx, target, NOW + 60_000)
    release()
    await h.ctx.settle()
    expect(batches).toBe(2)
    expect(h.db.rows("SELECT quantity FROM usage_hourly")).toEqual([{ quantity: 11 }])
  })

  it("stops a whole project after 300 events a minute, whatever the errors are", async () => {
    // Numbers are normalised away when grouping, so distinct errors need distinct words.
    const word = (i: number) =>
      `${"abcdefghijklmnopqrst"[Math.floor(i / 20)]}${"abcdefghijklmnopqrst"[i % 20]}`
    let refused = 0
    for (let i = 0; i < 320; i++) {
      const response = await send(
        post(path(), envelope([["event", errorEvent(`the ${word(i)} step failed`)]])),
      )
      if (response.status === 429) refused++
    }
    expect(refused).toBe(20)
    expect(h.queue.sent).toHaveLength(300)
  })

  it("honours a project's own limits", async () => {
    h.db.raw.exec("UPDATE projects SET issue_events_per_minute = 5 WHERE id = 7")
    const statuses: number[] = []
    for (let i = 0; i < 8; i++) statuses.push((await send(same())).status)
    expect(statuses).toEqual([200, 200, 200, 200, 200, 429, 429, 429])
  })

  it("refuses errors while a project is paused, without touching the queue", async () => {
    h.db.raw.exec(`UPDATE projects SET paused_until = ${NOW + 2 * 3_600_000} WHERE id = 7`)
    const response = await send(same())
    expect(response.status).toBe(429)
    expect(response.headers.get("x-sentry-rate-limits")).toMatch(/^3600:error:project:over_quota/)
    expect(h.queue.sent).toHaveLength(0)
    // Sessions are still counted: a paused project's release health stays true.
    expect((await send(post(path(), fixtureBytes("session-init.recorded.envelope")))).status).toBe(
      200,
    )
    expect(h.db.rows("SELECT * FROM session_hourly")).toHaveLength(1)
    expect((await send(same(), NOW + 3 * 3_600_000)).status).toBe(200)
  })
})

describe("the worker", () => {
  it("routes ingest, answers health, and hides everything else", async () => {
    const ok = await worker.fetch(
      post(path(), fixtureBytes("node-type-error.recorded.envelope")),
      h.env,
      h.ctx,
    )
    expect(ok.status).toBe(200)
    expect(
      (await worker.fetch(new Request("https://station.invalid/health"), h.env, h.ctx)).status,
    ).toBe(200)
    expect(
      (await worker.fetch(new Request("https://station.invalid/api/workers"), h.env, h.ctx)).status,
    ).toBe(404)
  })

  it("answers 500, not a stack trace, when the queue is down", async () => {
    const env = {
      ...h.env,
      QUEUE: { send: async () => Promise.reject(new Error("queue unavailable: internal detail")) },
    }
    const response = await worker.fetch(
      post(path(), fixtureBytes("node-type-error.recorded.envelope")),
      env,
      h.ctx,
    )
    expect(response.status).toBe(500)
    expect(await response.text()).not.toContain("internal detail")
  })
})
