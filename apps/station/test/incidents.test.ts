import { expect, it } from "vitest"
import worker from "../src/index.ts"
import { detectChangeSpikes, readIncident } from "../src/incidents.ts"
import { probeMonitors } from "../src/monitoring.ts"
import { recordChange } from "../src/releases.ts"
import { makeHarness } from "./harness.ts"

const minute = 60_000
const now = Date.UTC(2026, 11, 8, 17)

it("records multiple outage signals in one incident and attributes triage updates", async () => {
  const h = makeHarness()
  const env = { ...h.env, ADMIN_TOKEN: "station-token" }
  for (const slug of ["web", "api"]) {
    h.db.raw.prepare(`
      INSERT INTO uptime_monitors (app_slug, environment, slug, url)
      VALUES ('fixture-app', 'production', ?, 'https://example.invalid/health')
    `).run(slug)
  }
  await recordChange(h.db, {
    projectId: 7, environment: "production", release: "two", kind: "deploy",
    source: "forgegraph", externalId: "001", occurredAt: now - 5 * minute,
  })
  const fail = async () => new Response(null, { status: 503 })
  await probeMonitors(env, now, fail)
  await probeMonitors(env, now + minute, fail)
  await probeMonitors(env, now + 2 * minute, fail)
  const ok = async () => new Response(null, { status: 204 })
  await probeMonitors(env, now + 3 * minute, ok)
  expect(h.db.rows("SELECT id, severity FROM incidents")).toEqual([{ id: 1, severity: 1 }])
  expect(await readIncident(h.db, 1)).toMatchObject({
    changes: [{ release: "two" }],
    checks: [{ status: "up" }, { status: "up" }],
    timeline: [
      { kind: "opened" },
      { kind: "uptime.down" },
      { kind: "uptime.down" },
      { kind: "uptime.recovered" },
      { kind: "uptime.recovered" },
    ],
  })
  const call = (path: string, body: object, token: string) =>
    worker.fetch(new Request(`https://station.invalid${path}`, {
      method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body),
    }), env, h.ctx)
  const mint = async (scope: string) =>
    (await (await call("/v1/tokens", { name: scope, scope }, "station-token")).json() as { token: string }).token
  const reader = await mint("read")
  const writer = await mint("write")
  const route = "/v1/incidents/1/timeline"
  expect((await call(route, { kind: "acknowledge" }, reader)).status).toBe(403)
  expect((await call(route, { kind: "acknowledge" }, writer)).status).toBe(201)
  expect((await call(route, { kind: "acknowledge" }, writer)).status).toBe(409)
  expect((await call(route, { kind: "resolve", detail: "Both checks recovered." }, writer)).status).toBe(201)
  expect(await readIncident(h.db, 1)).toMatchObject({
    state: "resolved", owner: expect.stringMatching(/^write \([0-9a-f]{12}\)$/),
    timeline: expect.arrayContaining([{ kind: "resolve", actor: expect.any(String),
      detail: "Both checks recovered.", occurredAt: expect.any(Number) }]),
  })
})

it("opens one incident for a production spike after an identified change", async () => {
  const { db, env } = makeHarness()
  await recordChange(db, {
    projectId: 7, environment: "production", release: "new", kind: "deploy",
    source: "forgegraph", externalId: "002", occurredAt: now - 10 * minute,
  })
  const add = db.raw.prepare("INSERT INTO project_error_minutes (project_id, minute, errors) VALUES (7, ?, ?)")
  add.run(now - 16 * minute, 3)
  add.run(now - 5 * minute, 12)
  await worker.scheduled({ scheduledTime: now + 327 }, env)
  expect(db.rows("SELECT severity FROM incidents")).toEqual([{ severity: 2 }])
  await detectChangeSpikes(db, now + minute)
  expect(db.rows("SELECT severity, title FROM incidents")).toEqual([
    { severity: 2, title: "Errors increased after a change" },
  ])
  expect(db.rows("SELECT reference FROM alert_outbox")).toEqual([
    { reference: "fixture-app/new (12 reports; previous window 3)" },
  ])
})
