import { expect, it } from "vitest"
import { deliverAlerts, probeMonitors } from "../src/monitoring.ts"
import { makeHarness } from "./harness.ts"

const MINUTE = 60_000
const NOW = Date.UTC(2026, 11, 8, 16)

it("opens one outage on two consecutive failed minutes and records recovery", async () => {
  const { env, db } = makeHarness()
  db.raw.exec(`
    INSERT INTO uptime_monitors (app_slug, environment, slug, url)
    VALUES ('fixture-app', 'production', 'endpoint', 'https://example.invalid/health');
  `)
  const failed = async () => new Response(null, { status: 503 })
  await probeMonitors(env, NOW, failed)
  await probeMonitors(env, NOW, failed)
  expect(db.rows("SELECT kind FROM alert_outbox")).toEqual([])
  await probeMonitors(env, NOW + MINUTE, failed)
  await probeMonitors(env, NOW + MINUTE * 2, failed)
  await probeMonitors(env, NOW + MINUTE, failed)
  const recovered = async () => new Response(null, { status: 204 })
  await probeMonitors(env, NOW + MINUTE * 3, recovered)
  expect(db.rows("SELECT kind FROM alert_outbox ORDER BY created_at")).toEqual([
    { kind: "uptime.down" },
    { kind: "uptime.recovered" },
  ])
  expect(db.rows("SELECT status, consecutive_failures FROM uptime_monitors")).toEqual([
    { status: "up", consecutive_failures: 0 },
  ])
  expect(db.rows("SELECT status_code FROM uptime_runs ORDER BY minute")).toEqual([
    { status_code: 503 },
    { status_code: 503 },
    { status_code: 503 },
    { status_code: 204 },
  ])
})

it("retries an email failure and does not send a delivered alert again", async () => {
  const h = makeHarness()
  h.db.raw.exec(`
    INSERT INTO alert_outbox (id, app_slug, environment, kind, reference, created_at)
    VALUES ('one', 'fixture-app', 'production', 'uptime.down', 'endpoint', ${NOW});
  `)
  let attempts = 0
  const email = {
    async send(message: { to: string; text: string }) {
      expect(message.to).toBe("operator@example.invalid")
      expect(message.text).toContain("fixture-app")
      attempts += 1
      if (attempts === 1) throw new Error("delivery unavailable")
    },
  }
  const env = {
    ...h.env,
    EMAIL: email,
    ALERT_FROM: "station@example.invalid",
    ALERT_TO: "operator@example.invalid",
  }
  await deliverAlerts(env, NOW)
  await deliverAlerts(env, NOW)
  expect(attempts).toBe(1)
  await deliverAlerts(env, NOW + MINUTE * 5)
  await deliverAlerts(env, NOW + MINUTE * 10)
  expect(attempts).toBe(2)
  expect(h.db.rows("SELECT attempts, delivered_at FROM alert_outbox")).toEqual([
    { attempts: 2, delivered_at: NOW + MINUTE * 5 },
  ])
})

it("sends one digest for a noisy app and continues delivering other apps' alerts", async () => {
  const h = makeHarness()
  const add = h.db.raw.prepare(`
    INSERT INTO alert_outbox (id, app_slug, environment, kind, reference, created_at)
    VALUES (?, ?, 'production', 'issue.new', ?, ?)
  `)
  for (let i = 0; i < 200; i++) add.run(`noisy/${i}`, "fixture-app", "fixture", NOW + MINUTE)
  add.run("other/1", "other-app", "other", NOW + MINUTE)
  const sent: Array<{ subject: string; text: string }> = []
  const env = {
    ...h.env,
    EMAIL: { async send(message: { subject: string; text: string }) { sent.push(message) } },
    ALERT_FROM: "station@example.invalid",
    ALERT_TO: "operator@example.invalid",
  }
  await deliverAlerts(env, NOW + 2 * MINUTE)
  await deliverAlerts(env, NOW + 3 * MINUTE)
  expect(sent.filter((entry) => entry.subject.endsWith("fixture-app"))).toHaveLength(10)
  expect(sent.filter((entry) => entry.subject.endsWith("other-app"))).toHaveLength(1)
  await deliverAlerts(env, NOW + 60 * MINUTE)
  await deliverAlerts(env, NOW + 61 * MINUTE)
  const digests = sent.filter((entry) => entry.subject.includes("alert digest"))
  expect(digests).toHaveLength(1)
  expect(digests[0]?.text).toContain("issue new · 190")
  expect(h.db.rows("SELECT COUNT(*) AS count FROM alert_outbox WHERE digest_id IS NOT NULL"))
    .toEqual([{ count: 190 }])
})
