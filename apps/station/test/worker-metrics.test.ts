import { expect, it } from "vitest"
import worker from "../src/index.ts"
import { updateIncident } from "../src/incidents.ts"
import { evaluateInsights, listInsights, objectives } from "../src/insights.ts"
import { bindWorkerMetrics, collectWorkerMetrics, listWorkerMetrics } from "../src/worker-metrics.ts"
import { makeHarness } from "./harness.ts"

const hour = 3_600_000
const now = Date.UTC(2026, 11, 9, 2, 20)
const complete = Date.UTC(2026, 11, 9, 1)

it("collects only mapped, complete hours and budgets by deployment environment", async () => {
  const h = makeHarness()
  const env = { ...h.env, CF_ANALYTICS_ACCOUNT_ID: "account", CF_ANALYTICS_TOKEN: "analytics-token" }
  expect(await bindWorkerMetrics(h.db, "first-worker", 7, "production")).toMatchObject({ projectId: 7 })
  expect(await bindWorkerMetrics(h.db, "first-worker", 8, "production")).toBeNull()
  expect(await bindWorkerMetrics(h.db, "unavailable", 7, "missing")).toBeNull()

  const makeRow = (scriptName: string, datetime: number) => ({
    dimensions: { scriptName, datetimeHour: new Date(datetime).toISOString() },
    sum: { requests: 1100, errors: 11, cpuTimeUs: 340000 },
    quantiles: { cpuTimeP50: 250, cpuTimeP99: 2750, wallTimeP95: 66000 },
  })
  let attempts = 0
  const send: typeof fetch = async (url, request) => {
    attempts += 1
    expect(url).toBe("https://api.cloudflare.com/client/v4/graphql")
    expect(new Headers(request?.headers).get("authorization")).toBe("Bearer analytics-token")
    return Response.json({
      data: { viewer: { accounts: [{ workersInvocationsAdaptive: [
        makeRow("first-worker", complete),
        makeRow("first-worker", complete + hour),
        makeRow("unmapped-worker", complete),
      ] }] } },
    })
  }
  await Promise.all([collectWorkerMetrics(env, now, send), collectWorkerMetrics(env, now, send)])
  expect(attempts).toBe(1)
  const data = await listWorkerMetrics(h.db, now, "fixture-app", "production", 1)
  expect(data).toMatchObject({
    collectedAt: now,
    hourly: [{ script: "first-worker", hour: complete, requests: 1100, errors: 11, wallP95Us: 66000 }],
  })
  expect(await objectives(h.db, now, "fixture-app", "production")).toEqual([
    expect.objectContaining({ kind: "worker", rate: 0.99, state: "below", remainingBudget: 0 }),
  ])
})

it("opens a single SEV2 for a fast production burn and re-arms after a measured recovery", async () => {
  const { db, env } = makeHarness()
  const run = (scheduledTime: number) => worker.scheduled({ scheduledTime: scheduledTime + 327 }, env)
  const at = Date.UTC(2026, 11, 9, 1, 15)
  const settled = Date.UTC(2026, 11, 9, 0)
  await bindWorkerMetrics(db, "fast", 7, "production")
  await bindWorkerMetrics(db, "quiet", 7, "production")
  await bindWorkerMetrics(db, "pending", 7, "production")
  db.raw.exec("INSERT INTO app_environments (app_slug, environment) VALUES ('fixture-app', 'staging')")
  await bindWorkerMetrics(db, "staging", 7, "staging")
  const add = db.raw.prepare("INSERT INTO worker_hourly (script, hour, requests, errors) VALUES (?, ?, ?, ?)")
  add.run("fast", settled, 1000, 15)
  add.run("quiet", settled, 20, 3)
  add.run("pending", settled + hour, 1000, 15)
  add.run("staging", settled, 1000, 25)

  await Promise.all([run(at), run(at)])
  expect(db.rows("SELECT severity, environment FROM incidents")).toEqual([
    { severity: 2, environment: "production" },
  ])
  expect(db.rows("SELECT kind, reference FROM alert_outbox")).toEqual([
    { kind: "worker.budget-burn", reference: expect.stringContaining("fast · 1h: 15/1000") },
  ])

  await updateIncident(db, 1, "resolve", "Mitigated", "operator", at + 5_000)
  db.raw.prepare("DELETE FROM worker_hourly WHERE script = ?").run("pending")
  add.run("fast", settled + hour, 1000, 16)
  await run(at + hour)
  expect(db.rows("SELECT id FROM incidents")).toHaveLength(1)
  expect(db.rows("SELECT id FROM alert_outbox")).toHaveLength(1)

  add.run("fast", settled + 2 * hour, 1000, 0)
  await run(at + 2 * hour)
  await run(at + hour)
  add.run("fast", settled + 3 * hour, 1000, 16)
  await run(at + 3 * hour)
  expect(db.rows("SELECT id FROM incidents")).toHaveLength(2)
  expect(db.rows("SELECT id FROM alert_outbox")).toHaveLength(2)
})

it("opens one slow-burn alert with six settled hours and skips missing history", async () => {
  const { db, env } = makeHarness()
  const at = Date.UTC(2026, 11, 9, 1, 15)
  const settled = Date.UTC(2026, 11, 9, 0)
  await bindWorkerMetrics(db, "steady", 7, "production")
  await bindWorkerMetrics(db, "incomplete", 7, "production")
  const add = db.raw.prepare("INSERT INTO worker_hourly (script, hour, requests, errors) VALUES (?, ?, ?, ?)")
  for (let offset = 0; offset < 6; offset++) {
    add.run("steady", settled - offset * hour, 1000, 7)
    if (offset !== 2) add.run("incomplete", settled - offset * hour, 1000, 7)
  }

  await worker.scheduled({ scheduledTime: at + 327 }, env)
  expect(db.rows("SELECT reference FROM alert_outbox")).toEqual([
    { reference: expect.stringContaining("steady · 6h: 42/6000") },
  ])
})

it("compares error rate and latency to the same UTC hour in previous weeks", async () => {
  const { db } = makeHarness()
  db.raw.exec("INSERT INTO app_environments (app_slug, environment) VALUES ('fixture-app', 'staging')")
  const recent = complete
  await bindWorkerMetrics(db, "baseline-test", 7, "staging")
  const add = db.raw.prepare(`
    INSERT INTO worker_hourly (script, hour, requests, errors, wall_p95_us)
    VALUES ('baseline-test', ?, 1000, ?, ?)
  `)
  const week = 7 * 24 * hour
  add.run(recent - 3 * week, 2, 100_000)
  add.run(recent - 2 * week, 3, 140_000)
  add.run(recent - week, 1, 120_000)
  add.run(recent - week + hour, 40, 600_000)
  add.run(recent, 5, 190_000)

  await evaluateInsights(db, now)
  expect(await listInsights(db, "fixture-app", "staging", false)).toEqual([
    expect.objectContaining({ kind: "objective", subject: "baseline-test", title: "Worker invocation errors above baseline" }),
    expect.objectContaining({ kind: "objective", subject: "baseline-test", title: "Worker wall time above baseline" }),
  ])
  expect(db.rows("SELECT id FROM alert_outbox")).toEqual([])
})
