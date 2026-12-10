import { afterEach, expect, it, vi } from "vitest"
import { cleanRawEvents } from "../src/environment-policy.ts"
import worker from "../src/index.ts"
import { DAY_MS } from "../src/limits.ts"
import { deliverAlerts } from "../src/monitoring.ts"
import { makeHarness } from "./harness.ts"

const NOW = Date.UTC(2026, 11, 9, 4, 20)

afterEach(() => vi.restoreAllMocks())

it("applies alert choices and raw retention independently for each app environment", async () => {
  vi.spyOn(Date, "now").mockReturnValue(NOW)
  const h = makeHarness()
  const send = vi.fn(async () => undefined)
  const env = { ...h.env, ADMIN_TOKEN: "admin", EMAIL: { send }, ALERT_FROM: "from", ALERT_TO: "to" }
  h.db.raw.exec("INSERT INTO app_environments (app_slug, environment) VALUES ('fixture-app', 'staging')")
  const api = (path: string, method = "GET", body?: unknown) => worker.fetch(
    new Request(`https://station.invalid/v1/${path}`, {
      method,
      headers: { authorization: "Bearer admin" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }), env, h.ctx,
  )
  const staging = "apps/fixture-app/policy?environment=staging"
  const production = "apps/fixture-app/policy?environment=production"
  expect(await (await api(staging)).json()).toMatchObject({ alertsEnabled: false, rawRetentionDays: 30 })
  const alert = h.db.raw.prepare(
    "INSERT INTO alert_outbox (id, app_slug, environment, kind, reference, created_at) VALUES (?, 'fixture-app', ?, 'issue.new', ?, ?)",
  )
  alert.run("old-staging", "staging", "old-staging", NOW - 1000)
  expect(await (await api(staging, "PATCH", { alertsEnabled: true, rawRetentionDays: 1 })).json())
    .toMatchObject({ alertsEnabled: true, rawRetentionDays: 1 })
  expect(await (await api(production)).json()).toMatchObject({ alertsEnabled: true, rawRetentionDays: 30 })
  expect((await api(staging, "PATCH", { rawRetentionDays: 31 })).status).toBe(400)
  alert.run("new-staging", "staging", "new-staging", NOW + 1000)
  alert.run("new-prod", "production", "new-prod", NOW + 1000)
  await deliverAlerts(env, NOW + 2000)
  expect(send).toHaveBeenCalledTimes(2)
  expect(h.db.rows("SELECT id FROM alert_outbox WHERE delivered_at IS NOT NULL ORDER BY id")).toEqual([
    { id: "new-prod" }, { id: "new-staging" },
  ])

  const old = NOW - 2 * DAY_MS
  const event = h.db.raw.prepare(`INSERT INTO events
    (project_id, event_id, issue_id, timestamp, received_at, level, environment, title, object_key, bytes)
    VALUES (7, ?, 'issue', ?, ?, 'error', ?, 'sample', ?, 1)`)
  const stagingId = "1".repeat(32)
  event.run(stagingId, old, old, "staging", "staging-raw")
  event.run("2".repeat(32), old, old, "production", "production-raw")
  await h.bucket.put("staging-raw", new Uint8Array([1]))
  await h.bucket.put("production-raw", new Uint8Array([1]))
  expect((await api(`events/7/${stagingId}`)).status).toBe(404)
  await cleanRawEvents(env, NOW)
  expect([...h.bucket.objects.keys()]).toEqual(["production-raw"])
  expect(h.db.rows("SELECT environment FROM events")).toEqual([{ environment: "production" }])
})
