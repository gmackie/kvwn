import { beforeEach, describe, expect, it } from "vitest"
import type {
  AppSummary,
  EventDetail,
  IssueDetail,
  IssuePage,
  ProjectKey,
  ProjectSummary,
  TokenInfo,
  UsageRow,
} from "../src/api-types.ts"
import { handleQueue } from "../src/consumer.ts"
import type { Env } from "../src/env.ts"
import worker from "../src/index.ts"
import { flushUsage } from "../src/usage.ts"
import {
  type Harness,
  KEY,
  envelope,
  errorEvent,
  makeHarness,
  makeLimiter,
  post,
} from "./harness.ts"

const ADMIN = "bootstrap-admin-token"
const BASE = "https://station.invalid"

let h: Harness
let env: Env
beforeEach(() => {
  h = makeHarness()
  env = {
    ...h.env,
    ADMIN_TOKEN: ADMIN,
    PROJECT_LIMITER: makeLimiter(Infinity),
    ISSUE_LIMITER: makeLimiter(Infinity),
  }
})

async function call<T = unknown>(
  method: string,
  path: string,
  options: { token?: string | null; body?: unknown } = {},
): Promise<{ status: number; body: T }> {
  const token = options.token === undefined ? ADMIN : options.token
  const response = await worker.fetch(
    new Request(`${BASE}${path}`, {
      method,
      headers: token === null ? {} : { authorization: `Bearer ${token}` },
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    }),
    env,
    h.ctx,
  )
  await h.ctx.settle()
  return { status: response.status, body: (await response.json()) as T }
}

/** Send events through ingest and the consumer, as an app would. */
async function report(
  events: ReadonlyArray<Record<string, unknown>>,
  project = 7,
  key = KEY,
): Promise<void> {
  for (const event of events) {
    const response = await worker.fetch(
      post(`/api/${project}/envelope/?sentry_key=${key}`, envelope([["event", event]])),
      env,
      h.ctx,
    )
    expect(response.status).toBe(200)
  }
  await h.ctx.settle()
  await handleQueue(h.queue.drain(), env)
}

const mint = async (scope: string, name = scope): Promise<string> =>
  (await call<{ token: string }>("POST", "/v1/tokens", { body: { name, scope } })).body.token

describe("tokens", () => {
  it("refuses requests with no token, a wrong token, or no way in at all", async () => {
    expect((await call("GET", "/v1/projects", { token: null })).status).toBe(401)
    expect((await call("GET", "/v1/projects", { token: "nope" })).status).toBe(401)
    // A station with no admin secret set has no way in, rather than a default one.
    const { ADMIN_TOKEN: _removed, ...withoutSecret } = env
    env = withoutSecret
    expect((await call("GET", "/v1/projects")).status).toBe(401)
    expect((await call("GET", "/v1/projects", { token: "" })).status).toBe(401)
  })

  it("gives each scope what it is for and no more", async () => {
    await report([errorEvent("Scoped")])
    const read = await mint("read")
    const write = await mint("write")
    expect(read).toMatch(/^kvwn_read_[0-9a-f]{48}$/)
    const issue = (await call<IssuePage>("GET", "/v1/issues", { token: read })).body.issues[0]!
    const path = `/v1/issues/7/${issue.id}`

    expect((await call("PATCH", path, { token: read, body: { status: "resolved" } })).status).toBe(
      403,
    )
    expect((await call("PATCH", path, { token: write, body: { status: "resolved" } })).status).toBe(
      200,
    )
    expect(
      (await call("POST", "/v1/projects", { token: write, body: { slug: "nope" } })).status,
    ).toBe(403)
    expect((await call("GET", "/v1/tokens", { token: write })).status).toBe(403)
    expect((await call<{ scope: string }>("GET", "/v1/whoami", { token: read })).body.scope).toBe(
      "read",
    )
  })

  it("stores only a hash, lists tokens without them, and revokes", async () => {
    const token = await mint("read", "laptop")
    expect(JSON.stringify(h.db.rows("SELECT * FROM api_tokens"))).not.toContain(token)
    const listed = (await call<TokenInfo[]>("GET", "/v1/tokens")).body
    expect(listed).toHaveLength(1)
    expect(listed[0]).toMatchObject({ name: "laptop", scope: "read", revokedAt: null })
    expect(JSON.stringify(listed)).not.toContain(token)

    expect((await call("GET", "/v1/projects", { token })).status).toBe(200)
    expect(
      h.db.rows<{ last_used_at: number }>("SELECT last_used_at FROM api_tokens")[0]!.last_used_at,
    ).toBeGreaterThan(0)
    expect((await call("DELETE", `/v1/tokens/${listed[0]!.id}`)).status).toBe(200)
    expect((await call("GET", "/v1/projects", { token })).status).toBe(401)
    expect((await call("POST", "/v1/tokens", { body: { name: "x", scope: "root" } })).status).toBe(
      400,
    )
    expect((await call("POST", "/v1/tokens", { body: { scope: "read" } })).status).toBe(400)
  })
})

describe("projects", () => {
  it("creates a project whose DSN works at once", async () => {
    const created = await call<ProjectSummary>("POST", "/v1/projects", {
      body: { slug: "demo-shop-mobile", name: "Demo Shop phone", platform: "react-native" },
    })
    expect(created.status).toBe(201)
    const project = created.body
    expect(project).toMatchObject({
      id: 9,
      slug: "demo-shop-mobile",
      name: "Demo Shop phone",
      dropTransactions: true,
      pausedUntil: null,
    })
    expect(project.limits).toEqual({
      eventsPerMinute: 300,
      issueEventsPerMinute: 30,
      eventsPerDay: 5000,
      rawPerIssuePerHour: 10,
    })
    const key = project.keys[0]!
    expect(key.dsn).toBe(`https://${key.publicKey}@station.invalid/9`)
    expect(key.publicKey).toMatch(/^[0-9a-f]{32}$/)

    await report([errorEvent("First error from a new project")], 9, key.publicKey)
    const page = (await call<IssuePage>("GET", "/v1/issues?project=demo-shop-mobile")).body
    expect(page.issues.map((i) => i.title)).toEqual(["TypeError: First error from a new project"])
    const listed = (await call<ProjectSummary[]>("GET", "/v1/projects")).body
    expect(listed.map((p) => p.slug)).toEqual(["fixture-app", "other-app", "demo-shop-mobile"])
    expect(listed[2]!.today).toEqual({ accepted: 1, rateLimited: 0, overQuota: 0 })
  })

  it("rejects a bad or taken slug and bodies that are not JSON objects", async () => {
    for (const slug of ["A", "ab", "Has Spaces", "-lead", "trail-", undefined]) {
      expect((await call("POST", "/v1/projects", { body: { slug } })).status, String(slug)).toBe(
        400,
      )
    }
    expect((await call("POST", "/v1/projects", { body: { slug: "fixture-app" } })).status).toBe(409)
    expect((await call("POST", "/v1/projects", { body: [1] })).status).toBe(400)
  })

  it("shows a project as paused only while it is", async () => {
    h.db.raw.exec(
      `UPDATE projects SET paused_until = ${Date.now() + 60_000} WHERE id = 7; UPDATE projects SET paused_until = 5 WHERE id = 8`,
    )
    const [seven, eight] = (await call<ProjectSummary[]>("GET", "/v1/projects")).body
    expect(seven!.pausedUntil).toBeGreaterThan(Date.now())
    expect(eight!.pausedUntil).toBeNull()
  })
})

describe("the app catalogue", () => {
  it("records the deployed destination separately from observed telemetry", async () => {
    const path = "/v1/projects/7/environments/production"
    const initial = (await call<AppSummary>("GET", "/v1/apps/fixture-app")).body
    expect(initial.services[0]!.environments[0]).toMatchObject({
      destination: "unknown",
      configuredAt: null,
      lastReportHour: null,
      reportState: "awaiting",
    })
    const configured = await call<AppSummary>("PATCH", path, { body: { destination: "kvwn" } })
    expect(configured.status).toBe(200)
    expect(configured.body.services[0]!.environments[0]).toMatchObject({
      destination: "kvwn",
      configuredAt: expect.any(Number),
      lastReportHour: null,
    })
    await report([errorEvent("First real report")])
    const seen = (await call<AppSummary>("GET", "/v1/apps/fixture-app")).body
    expect(seen.services[0]!.environments[0]).toMatchObject({
      destination: "kvwn",
      lastReportHour: expect.any(Number),
    })
    expect(
      (
        await call("PATCH", "/v1/projects/7/environments/staging", {
          body: { destination: "kvwn" },
        })
      ).status,
    ).toBe(404)
  })

  it("distinguishes receipts before, during and after the cutover hour", async () => {
    const hour = Math.floor(Date.now() / 3_600_000) * 3_600_000
    expect((await call("PATCH", "/v1/projects/7/environments/production", {
      body: { destination: "kvwn" },
    })).status).toBe(200)
    h.db.raw.exec(`
      UPDATE project_environments SET configured_at = ${hour + 60_000}
      WHERE project_id = 7 AND environment = 'production';
      INSERT INTO usage_hourly (project_id, hour, category, outcome, quantity)
      VALUES (7, ${hour - 3_600_000}, 'error', 'accepted', 1);
    `)
    for (const [reportHour, state] of [
      [hour - 3_600_000, "before_cutover"],
      [hour, "cutover_hour"],
      [hour + 3_600_000, "observed"],
    ] as const) {
      h.db.raw.exec(`UPDATE usage_hourly SET hour = ${reportHour} WHERE project_id = 7`)
      const app = (await call<AppSummary>("GET", "/v1/apps/fixture-app")).body
      expect(app.services[0]!.environments[0]).toMatchObject({
        lastReportHour: reportHour,
        reportState: state,
      })
    }
  })

  it("groups existing services under an app without changing their DSNs", async () => {
    const app = await call<AppSummary>("POST", "/v1/apps", {
      body: { slug: "one-app", name: "One app" },
    })
    expect(app.status).toBe(201)
    expect(app.body).toMatchObject({ slug: "one-app", name: "One app", services: [] })
    expect((await call("PATCH", "/v1/projects/7", { body: { app: "one-app" } })).status).toBe(200)
    expect(
      (await call("PATCH", "/v1/projects/other-app", { body: { app: "one-app" } })).status,
    ).toBe(200)
    const list = (await call<AppSummary[]>("GET", "/v1/apps")).body
    expect(list.map((a) => a.slug)).toEqual(["one-app"])
    expect(list[0]!.services.map((s) => [s.id, s.slug])).toEqual([
      [7, "fixture-app"],
      [8, "other-app"],
    ])
    await report([errorEvent("Same DSN works")])
    expect((await call<AppSummary>("GET", "/v1/apps/one-app")).body.services[0]).toMatchObject({
      environments: [{ environment: "production", activeKeys: 1, acceptedToday: 1 }],
    })
  })

  it("creates and lists a staging key for a service", async () => {
    const path = "/v1/projects/fixture-app/keys"
    const key = await call<ProjectKey>("POST", path, {
      body: { environment: "staging", eventsPerDay: 250 },
    })
    expect(key.status).toBe(201)
    expect(key.body).toMatchObject({
      environment: "staging",
      dsn: `https://${key.body.publicKey}@station.invalid/7`,
    })
    const listed = (await call<ProjectKey[]>("GET", path)).body
    expect(listed.map((k) => [k.environment, k.publicKey])).toEqual([
      ["production", KEY],
      ["staging", key.body.publicKey],
    ])
    await report([errorEvent("Environment from DSN")], 7, key.body.publicKey)
    const app = (await call<AppSummary>("GET", "/v1/apps/fixture-app")).body
    expect(app.environments).toEqual(["production", "staging"])
    expect(app.services[0]!.environments).toMatchObject([
      { environment: "production", acceptedToday: 0 },
      { environment: "staging", acceptedToday: 1, eventsPerDay: 250 },
    ])
    const page = (await call<IssuePage>("GET", "/v1/issues?project=7")).body
    const issue = (await call<IssueDetail>("GET", `/v1/issues/7/${page.issues[0]!.id}`)).body
    expect(issue.environments).toMatchObject([{ environment: "staging", events: 1 }])
    expect(
      (await call<UsageRow[]>("GET", "/v1/usage?project=7&environment=staging")).body,
    ).toMatchObject([{ outcome: "accepted", quantity: 1 }])
    expect(
      (await call<UsageRow[]>("GET", "/v1/usage?project=7&environment=production")).body,
    ).toEqual([])
  })

  it("requires admin scope and validates the requested environment and cap", async () => {
    const { body } = await call<{ token: string }>("POST", "/v1/tokens", {
      body: { name: "reader", scope: "read" },
    })
    const keyRoute = "/v1/projects/7/keys"
    expect((await call("GET", "/v1/apps", { token: body.token })).status).toBe(200)
    expect(
      (await call("POST", keyRoute, { token: body.token, body: { environment: "staging" } }))
        .status,
    ).toBe(403)
    expect((await call("POST", keyRoute, { body: {} })).status).toBe(400)
    expect((await call("POST", keyRoute, { body: { environment: "../production" } })).status).toBe(
      400,
    )
    expect(
      (await call("POST", keyRoute, { body: { environment: "staging", eventsPerDay: 0 } })).status,
    ).toBe(400)
  })
})

describe("issues", () => {
  it("lists unresolved issues newest first, and filters", async () => {
    await report([errorEvent("Oldest", "a", { timestamp: (Date.now() - 3_600_000) / 1000 })])
    await report([errorEvent("Newest", "b"), errorEvent("Newest", "b")])
    await report([errorEvent("Elsewhere", "c")], 8, "22222222222222222222222222222222")

    const all = (await call<IssuePage>("GET", "/v1/issues")).body
    expect(all.issues.map((i) => [i.project, i.title, i.events, i.state])).toEqual([
      ["other-app", "TypeError: Elsewhere", 1, "new"],
      ["fixture-app", "TypeError: Newest", 2, "new"],
      ["fixture-app", "TypeError: Oldest", 1, "new"],
    ])
    expect(all.next).toBeUndefined()
    expect((await call<IssuePage>("GET", "/v1/issues?project=7")).body.issues).toHaveLength(2)
    expect(
      (await call<IssuePage>("GET", "/v1/issues?query=old")).body.issues.map((i) => i.title),
    ).toEqual(["TypeError: Oldest"])
    expect((await call<IssuePage>("GET", "/v1/issues?query=%25")).body.issues).toEqual([])
    expect((await call<IssuePage>("GET", "/v1/issues?status=resolved")).body.issues).toEqual([])
    expect((await call("GET", "/v1/issues?status=bogus")).status).toBe(400)
    expect((await call("GET", "/v1/issues?project=missing")).status).toBe(404)
  })

  it("searches full titles longer than D1's LIKE pattern limit", async () => {
    const message = "Could not finish saving the %_ label after the request timed out"
    await report([errorEvent(message, "exact"), errorEvent(message.replace("%_", "XY"), "other")])

    // Node SQLite allows longer LIKE patterns than hosted D1.
    h.db.raw.function("like", (pattern, _value, _escape) => {
      expect(Buffer.byteLength(String(pattern))).toBeGreaterThan(50)
      throw new Error("LIKE or GLOB pattern too complex")
    })

    const page = await call<IssuePage>("GET", `/v1/issues?query=${encodeURIComponent(message.toUpperCase())}`)
    expect(page.status).toBe(200)
    expect(page.body.issues.map((issue) => issue.title)).toEqual([`TypeError: ${message}`])
  })

  it("pages without skipping or repeating", async () => {
    const words = ["alpha", "bravo", "charlie", "delta", "echo"]
    for (const [i, word] of words.entries()) {
      await report([
        errorEvent(`${word} failed`, word, { timestamp: (Date.now() - i * 60_000) / 1000 }),
      ])
    }
    const first = (await call<IssuePage>("GET", "/v1/issues?limit=2")).body
    const second = (await call<IssuePage>("GET", `/v1/issues?limit=2&before=${first.next}`)).body
    const third = (await call<IssuePage>("GET", `/v1/issues?limit=2&before=${second.next}`)).body
    expect([...first.issues, ...second.issues, ...third.issues].map((i) => i.title)).toEqual(
      words.map((w) => `TypeError: ${w} failed`),
    )
    expect(third.next).toBeUndefined()
  })

  it("paginates identical issue sightings in different services and filters by app", async () => {
    const event = errorEvent("Shared failure", "run", { timestamp: Math.floor(Date.now() / 1000) })
    await report([event])
    await report([event], 8, "22222222222222222222222222222222")

    const first = (await call<IssuePage>("GET", "/v1/issues?environment=production&limit=1")).body
    expect(first.issues.map((i) => i.projectId)).toEqual([8])
    expect(first.next).toBeDefined()
    const second = (
      await call<IssuePage>("GET", `/v1/issues?environment=production&limit=1&before=${first.next}`)
    ).body
    expect(second.issues.map((i) => i.projectId)).toEqual([7])
    expect(second.next).toBeUndefined()
    expect(
      (await call<IssuePage>("GET", "/v1/issues?app=fixture-app&environment=production")).body.issues
        .map((i) => i.projectId),
    ).toEqual([7])
    expect(
      (await call<IssuePage>("GET", "/v1/issues?app=fixture-app&environment=staging")).body.issues,
    ).toEqual([])
  })

  it("shows one issue with its counts, tags and stored events, by full or short id", async () => {
    await report(
      Array.from({ length: 3 }, () =>
        errorEvent("Detail me", "detail", { contexts: { os: { name: "iOS", version: "18.2" } } }),
      ),
    )
    const { id } = (await call<IssuePage>("GET", "/v1/issues")).body.issues[0]!
    const detail = (await call<IssueDetail>("GET", `/v1/issues/fixture-app/${id.slice(0, 8)}`)).body
    expect(detail).toMatchObject({
      id,
      events: 3,
      type: "TypeError",
      value: "Detail me",
      state: "new",
      handled: true,
      culprit: "detail (/srv/app/src/checkout.mjs)",
    })
    expect(detail.hourly.reduce((n, h) => n + h.events, 0)).toBe(3)
    expect(detail.tags).toEqual({
      environment: [{ value: "production", events: 3 }],
      os: [{ value: "iOS 18.2", events: 3 }],
      release: [{ value: "fixture-app@1.4.2", events: 3 }],
    })
    expect(detail.recentEvents).toHaveLength(3)

    const event = (
      await call<EventDetail>("GET", `/v1/events/7/${detail.recentEvents[0]!.eventId}`)
    ).body
    expect(event.issueId).toBe(id)
    expect((event.event.exception as { values: Array<{ value: string }> }).values[0]!.value).toBe(
      "Detail me",
    )
    expect((await call("GET", "/v1/issues/7/zzzz")).status).toBe(400)
    expect((await call("GET", "/v1/issues/7/abcdef")).status).toBe(404)
    expect((await call("GET", "/v1/events/7/00000000")).status).toBe(404)
  })

  it("resolves, ignores and reopens, and a resolved issue that recurs comes back as regressed", async () => {
    await report([errorEvent("Lifecycle")])
    const { id } = (await call<IssuePage>("GET", "/v1/issues")).body.issues[0]!
    const path = `/v1/issues/7/${id}`

    const resolved = (await call<IssueDetail>("PATCH", path, { body: { status: "resolved" } })).body
    expect(resolved.state).toBe("resolved")
    expect(resolved.resolvedAt).toBeGreaterThan(0)
    expect((await call<IssuePage>("GET", "/v1/issues")).body.issues).toEqual([])
    expect((await call<IssuePage>("GET", "/v1/issues?status=all")).body.issues).toHaveLength(1)

    await new Promise((r) => setTimeout(r, 5))
    await report([errorEvent("Lifecycle")])
    const back = (await call<IssueDetail>("GET", path)).body
    expect(back).toMatchObject({ state: "regressed", regressions: 1, events: 2, resolvedAt: null })

    expect(
      (await call<IssueDetail>("PATCH", path, { body: { status: "ignored" } })).body.state,
    ).toBe("ignored")
    expect(
      (await call<IssueDetail>("PATCH", path, { body: { status: "unresolved" } })).body.state,
    ).toBe("regressed")
    expect(
      (await call<IssueDetail>("PATCH", path, { body: { status: "resolved" } })).body,
    ).toMatchObject({ state: "resolved", regressedAt: null })
    expect((await call("PATCH", path, { body: { status: "deleted" } })).status).toBe(400)
  })

  it("calls an issue ongoing once it is a day old", async () => {
    await report([
      errorEvent("Old news", "old", { timestamp: (Date.now() - 3 * 86_400_000) / 1000 }),
    ])
    expect((await call<IssuePage>("GET", "/v1/issues")).body.issues[0]!.state).toBe("ongoing")
  })
})

describe("usage and routing", () => {
  it("adds up what happened per day, project, kind and outcome", async () => {
    await report([errorEvent("Counted"), errorEvent("Counted")])
    await worker.fetch(
      post(
        `/api/7/envelope/?sentry_key=${KEY}`,
        envelope([
          ["transaction", {}],
          ["replay_event", {}],
        ]),
      ),
      env,
      h.ctx,
    )
    await flushUsage(h.db, Date.now(), true)
    const rows = (await call<UsageRow[]>("GET", "/v1/usage?project=7&days=2")).body
    expect(rows.map((r) => [r.category, r.outcome, r.quantity])).toEqual([
      ["error", "accepted", 2],
      ["replay", "unsupported", 1],
      ["transaction", "unsupported", 1],
    ])
    expect(rows[0]!.day % 86_400_000).toBe(0)
  })

  it("answers unknown routes with JSON, and health without a token", async () => {
    const missing = await call<{ error: string }>("GET", "/v1/nope")
    expect(missing.status).toBe(404)
    expect(missing.body.error).toContain("/v1/nope")
    expect((await call("DELETE", "/v1/projects")).status).toBe(404)
    const health = await worker.fetch(new Request(`${BASE}/health`), env, h.ctx)
    expect(await health.json()).toMatchObject({ ok: true })
  })
})
