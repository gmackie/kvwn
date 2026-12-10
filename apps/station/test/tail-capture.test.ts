import { expect, it } from "vitest"
import { gunzipText } from "../src/gzip.ts"
import worker from "../src/index.ts"
import { bindWorkerMetrics } from "../src/worker-metrics.ts"
import { makeHarness } from "./harness.ts"

it("routes mapped uncaught Worker exceptions through the regular scrubbed ingest queue", async () => {
  const h = makeHarness()
  h.db.raw.exec(`
    INSERT INTO app_environments (app_slug, environment) VALUES ('fixture-app', 'staging');
    INSERT INTO project_environments (project_id, environment) VALUES (7, 'staging');
  `)
  await bindWorkerMetrics(h.db, "stage-worker", 7, "staging")
  const exception = {
    name: "TypeError",
    message: "Missing configuration",
    timestamp: Date.now(),
    stack: "TypeError: Missing configuration\n    at entry (worker.js:15:7)",
  }
  const invocation = {
    scriptName: "stage-worker",
    outcome: "exception",
    event: { request: { headers: { authorization: "private-token" } } },
    logs: [{ message: ["private-log-message"] }],
    exceptions: [exception],
  }
  worker.tail([
    invocation,
    { ...invocation, scriptName: "unmapped" },
    { ...invocation, outcome: "ok", exceptions: [] },
  ], h.env, h.ctx)
  await h.ctx.settle()
  const queued = h.queue.sent[0]
  expect(h.queue.sent).toHaveLength(1)
  expect(queued).toMatchObject({ v: 2, environment: "staging", projectId: 7 })

  const batch = h.queue.drain()
  await worker.queue(batch, h.env)
  expect(batch.acked).toHaveLength(1)
  expect(h.db.rows("SELECT title, handled FROM issues")).toEqual([
    { title: "TypeError: Missing configuration", handled: 0 },
  ])
  const stored = h.bucket.objects.values().next().value
  expect(stored).toBeDefined()
  const content = await gunzipText(stored!)
  expect(content).toContain("stage-worker")
  expect(content).toContain('"lineno":15')
  expect(content).not.toContain("private-token")
  expect(content).not.toContain("private-log-message")
})
