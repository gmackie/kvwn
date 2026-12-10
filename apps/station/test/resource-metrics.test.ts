import { afterEach, expect, it, vi } from "vitest"
import worker from "../src/index.ts"
import { collectResourceMetrics } from "../src/resource-metrics.ts"
import { makeHarness } from "./harness.ts"

const now = Date.UTC(2026, 11, 9, 5, 20)
const hour = "2026-12-09T04:00:00Z"
const day = "2026-12-09"
const queueId = "0".repeat(32)
const databaseId = "6418437e-1683-4437-9433-03e17f87d703"
const staleQueue = "1".repeat(32)

afterEach(() => vi.restoreAllMocks())

it("collects Cloudflare Queue and D1 readings by explicit Worker app environment", async () => {
  vi.spyOn(Date, "now").mockReturnValue(now)
  const h = makeHarness()
  const env = { ...h.env, ADMIN_TOKEN: "test-admin", CF_ANALYTICS_TOKEN: "analytics", CF_ANALYTICS_ACCOUNT_ID: "account" }
  const api = (url: string, options?: RequestInit) =>
    worker.fetch(new Request(`https://station.invalid/v1/platform-metrics${url}`, {
      ...options, headers: { authorization: "Bearer test-admin" },
    }), env, h.ctx)
  for (const [kind, id, name] of [["queue", queueId, "uploads"], ["d1", databaseId, "state"]]) {
    const result = await api("", { method: "POST", body: JSON.stringify({ kind, id, name, project: "fixture-app", environment: "production" }) })
    expect(result.status).toBe(201)
  }
  const send = vi.fn<typeof fetch>(async (_url, init) => {
    const { query } = JSON.parse(typeof init?.body === "string" ? init.body : "") as { query: string }
    if (query.includes("queueMessageOperations")) return Response.json({
      data: { viewer: { accounts: [{
        queueMessageOperationsAdaptiveGroups: [
          { dimensions: { queueId, datetimeHour: hour, actionType: "WriteMessage", outcome: "success" }, count: 12 },
          { dimensions: { queueId, datetimeHour: hour, actionType: "ReadMessage", outcome: "dlq" }, count: 2, avg: { lagTime: 4200 } },
          { dimensions: { queueId: staleQueue, datetimeHour: hour, actionType: "WriteMessage" }, count: 900 },
        ],
        queueBacklogAdaptiveGroups: [{ dimensions: { queueId, datetimeHour: hour }, avg: { messages: 5, bytes: 1000 } }],
      }] } },
    })
    return Response.json({
      data: { viewer: { accounts: [{
        d1AnalyticsAdaptiveGroups: [{ dimensions: { databaseId, date: day }, sum: { rowsRead: 200, rowsWritten: 10,
          readQueries: 20, writeQueries: 5 }, quantiles: { queryBatchTimeMsP90: 12 } }],
        d1StorageAdaptiveGroups: [{ dimensions: { databaseId, date: day }, max: { databaseSizeBytes: 24000 } }],
      }] } },
    })
  })
  await collectResourceMetrics(env, now, send)
  await collectResourceMetrics(env, now, send)
  expect(send).toHaveBeenCalledTimes(2)
  const reply = await api("?app=fixture-app&environment=production")
  const body = await reply.json() as Awaited<ReturnType<typeof import("../src/resource-metrics.ts").listResourceMetrics>>
  expect(body.bindings).toHaveLength(2)
  expect(body.samples).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: queueId, kind: "queue", period: "hour",
      values: expect.objectContaining({ writes: 12, reads: 2, deadLetters: 2, backlog: 5, lagMs: 4200 }) }),
    expect.objectContaining({ id: databaseId, kind: "d1", period: "day",
      values: expect.objectContaining({ rowsRead: 200, rowsWritten: 10, sizeBytes: 24000, queryP90Ms: 12 }) }),
  ]))
  expect(body.samples).toHaveLength(2)
  expect(await (await api("?app=fixture-app&environment=staging")).json()).toEqual({ bindings: [], samples: [] })
  const tool = await worker.fetch(new Request("https://station.invalid/mcp", {
    method: "POST",
    headers: { authorization: "Bearer test-admin" },
    body: JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "query_resource_metrics", arguments: { app: "fixture-app", kind: "d1" } },
    }),
  }), env, h.ctx)
  expect(await tool.json()).toMatchObject({
    result: { isError: false, structuredContent: { data: { samples: [expect.objectContaining({ id: databaseId })] } } },
  })
  const app = await worker.fetch(new Request("https://station.invalid/app/fixture-app"), {
    ...env, DASHBOARD_AUD: "test-audience",
  }, { ...h.ctx, access: { aud: "test-audience", getIdentity: async () => ({ email: "operator@example.com" }) } })
  expect(app.status).toBe(200)
  expect(await app.text()).toContain("Queues · latest complete hour")
})

it("retries a failed dataset independently without refreshing a completed one", async () => {
  const h = makeHarness()
  const env = { ...h.env, CF_ANALYTICS_TOKEN: "analytics", CF_ANALYTICS_ACCOUNT_ID: "account" }
  const insert = h.db.raw.prepare(
    "INSERT INTO resource_metrics_bindings (kind, resource_id, name, project_id, environment) VALUES (?, ?, ?, 7, 'production')",
  )
  insert.run("queue", queueId, "uploads")
  insert.run("d1", databaseId, "state")
  const send = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ data: { viewer: { accounts: [{
      queueMessageOperationsAdaptiveGroups: [],
      queueBacklogAdaptiveGroups: [],
    }] } } }))
    .mockResolvedValueOnce(Response.json({ errors: [{ message: "upstream failed" }] }))
    .mockResolvedValueOnce(Response.json({ data: { viewer: { accounts: [{
      d1AnalyticsAdaptiveGroups: [],
      d1StorageAdaptiveGroups: [{ dimensions: { databaseId, date: day }, max: { databaseSizeBytes: 24000 } }],
    }] } } }))
  await expect(collectResourceMetrics(env, now, send)).rejects.toThrow("Cloudflare d1 analytics")
  await collectResourceMetrics(env, now + 300_000, send)
  expect(send).toHaveBeenCalledTimes(3)
  expect(h.db.rows("SELECT resource_id, values_json FROM resource_metrics_samples")).toEqual([
    { resource_id: databaseId, values_json: JSON.stringify({ sizeBytes: 24000 }) },
  ])
})
