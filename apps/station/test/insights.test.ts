import { expect, it } from "vitest"
import { evaluateInsights, listInsights, objectives } from "../src/insights.ts"
import { DAY_MS, dayOf } from "../src/limits.ts"
import { settledWorkerHour } from "../src/worker-metrics.ts"
import { makeHarness } from "./harness.ts"

const hour = 3_600_000
const now = Date.UTC(2026, 11, 9, 2)

it("evaluates budgets with enough data and identifies a stale probe", async () => {
  const { db } = makeHarness()
  db.raw.exec(`
    INSERT INTO uptime_monitors (app_slug, environment, slug, url, last_checked_at)
    VALUES ('fixture-app', 'production', 'website', 'https://example.invalid', ${now});
    INSERT INTO uptime_hourly (monitor_id, hour, checks, passed, latency_ms)
    VALUES (1, ${now - hour}, 60, 59, 1000);
    UPDATE projects SET platform = 'react-native' WHERE id = 7;
    INSERT INTO session_hourly (project_id, release, environment, hour, started, crashed)
    VALUES (7, 'v2', 'production', ${now - hour}, 30, 1);
  `)
  expect(await objectives(db, now, "fixture-app", "production")).toMatchObject([
    { kind: "uptime", good: 59, total: 60, state: "below", remainingBudget: 0 },
    { kind: "crash-free", total: 30, state: "insufficient", remainingBudget: null },
  ])
  expect((await objectives(db, now + hour, null, null))[0]?.state).toBe("insufficient")
})

it("closes resolved findings and never resurrects them when an older scan is replayed", async () => {
  const { db } = makeHarness()
  const set = db.raw.prepare("UPDATE project_environments SET destination = ? WHERE project_id = 7")
  set.run("sentry")
  await evaluateInsights(db, now)
  expect(await listInsights(db, "fixture-app", null, false)).toMatchObject([
    { title: "Service still sends to Sentry", openedAt: now, closedAt: null },
  ])
  set.run("kvwn")
  await evaluateInsights(db, now + hour)
  expect(await listInsights(db, "fixture-app", null, false)).toEqual([])
  set.run("sentry")
  await evaluateInsights(db, now)
  expect(await listInsights(db, "fixture-app", null, true)).toMatchObject([
    { title: "Service still sends to Sentry", openedAt: now, closedAt: now + hour },
  ])
  await evaluateInsights(db, now + 2 * hour)
  expect(await listInsights(db, "fixture-app", null, false)).toMatchObject([
    { title: "Service still sends to Sentry", openedAt: now + 2 * hour, closedAt: null },
  ])
})

it("detects Queue backlog growth and D1 latency, with no recovery signal during a collection failure", async () => {
  const { db } = makeHarness()
  const latest = settledWorkerHour(now)
  const yesterday = dayOf(now) - DAY_MS
  db.raw.exec(`
    INSERT INTO app_environments (app_slug, environment) VALUES ('fixture-app', 'staging');
    INSERT INTO resource_metrics_bindings (kind, resource_id, name, project_id, environment) VALUES
      ('queue', 'uploads', 'Uploads', 7, 'staging'),
      ('d1', 'store', 'Store', 7, 'production');
    UPDATE resource_metrics_collection SET completed_hour = ${latest}, attempted_at = ${now};
  `)
  const add = db.raw.prepare("INSERT INTO resource_metrics_samples VALUES (?, ?, ?, ?)")
  for (const [offset, backlog] of [[2, 10], [1, 20], [0, 32]] as const) {
    add.run("queue", "uploads", latest - offset * hour, JSON.stringify({ backlog }))
  }
  for (const [offset, queryP90Ms] of [[3, 3], [2, 4], [1, 4], [0, 12]] as const) {
    add.run("d1", "store", yesterday - offset * DAY_MS, JSON.stringify({ readQueries: 100, queryP90Ms }))
  }
  add.run("d1", "store", dayOf(now), JSON.stringify({ readQueries: 100, queryP90Ms: 100 }))
  await evaluateInsights(db, now)
  const newFindings = await listInsights(db, "fixture-app", null, false)
  expect(newFindings.map(({ id, environment }) => [id, environment])).toEqual([
    ["platform.d1.latency/store", "production"], ["platform.queue.backlog/uploads", "staging"],
  ])
  await evaluateInsights(db, now + hour)
  expect(await listInsights(db, "fixture-app", "staging", false)).toHaveLength(1)
  add.run("queue", "uploads", latest + hour, JSON.stringify({ backlog: 12 }))
  db.raw.prepare("UPDATE resource_metrics_collection SET completed_hour = ? WHERE kind = 'queue'").run(latest + hour)
  await evaluateInsights(db, now + hour + 1)
  expect(await listInsights(db, "fixture-app", "staging", false)).toEqual([])
  expect(await listInsights(db, "fixture-app", "production", false)).toHaveLength(1)
})
