import { expect, it } from "vitest"
import worker from "../src/index.ts"
import { checkIn, detectOverdueJobs, readJob, registerJob, setJobEnabled } from "../src/jobs.ts"
import { envelope, KEY, makeHarness, post } from "./harness.ts"

const minute = 60_000
const now = Date.UTC(2026, 11, 8, 17)
const config = {
  app: "fixture-app", environment: "production", slug: "reconcile",
  intervalMinutes: 10, graceMinutes: 1, runtimeMinutes: 3,
}

it("detects a missed start, an overrun and an error once each and preserves run history", async () => {
  const { db } = makeHarness()
  const job = await registerJob(db, config, now, null)
  expect(job?.id).toBe(1)
  await detectOverdueJobs(db, now + 10 * minute)
  expect((await readJob(db, 1))?.state).toBe("waiting")
  await detectOverdueJobs(db, now + 11 * minute)
  await detectOverdueJobs(db, now + 12 * minute)
  expect((await readJob(db, 1))?.state).toBe("missed")

  await checkIn(db, 1, "first", "running", now + 13 * minute)
  await checkIn(db, 1, "first", "running", now + 15 * minute)
  await detectOverdueJobs(db, now + 16 * minute)
  expect((await readJob(db, 1))?.state).toBe("timed_out")
  await checkIn(db, 1, "first", "error", now + 17 * minute)
  await checkIn(db, 1, "first", "ok", now + 18 * minute)
  expect((await readJob(db, 1))?.state).toBe("error")
  expect(db.rows("SELECT kind FROM alert_outbox ORDER BY created_at")).toEqual([
    { kind: "job.missed" }, { kind: "job.timed_out" }, { kind: "job.failed" },
  ])

  await setJobEnabled(db, 1, false, now + 18 * minute)
  await detectOverdueJobs(db, now + 100 * minute)
  expect((await readJob(db, 1))?.enabled).toBe(false)
  expect(await checkIn(db, 1, "ignored", "ok", now + 110 * minute)).toBeNull()
  await setJobEnabled(db, 1, true, now + 120 * minute)
  expect((await readJob(db, 1))?.state).toBe("waiting")
  await checkIn(db, 1, "second", "ok", now + 121 * minute)
  expect((await readJob(db, 1))?.history.map((run) => run.status)).toEqual(["ok", "error"])
})

it("accepts an SDK check-in only for the explicitly bound service", async () => {
  const h = makeHarness()
  await registerJob(h.db, config, now, 7)
  await registerJob(h.db, { ...config, slug: "private-job" }, now, null)
  const runId = "0661cd16495c4344a2c412c0a84f9604"
  const send = (slug: string, status: string, key = KEY, project = 7) =>
    worker.fetch(post(
      `/api/${project}/envelope/?sentry_key=${key}`,
      envelope([["check_in", { monitor_slug: slug, check_in_id: runId, status, environment: "staging" }]]),
    ), h.env, h.ctx)
  expect((await send("reconcile", "ok", "22222222222222222222222222222222", 8)).status).toBe(200)
  expect((await readJob(h.db, 1))?.state).toBe("waiting")
  expect((await send("reconcile", "in_progress")).status).toBe(200)
  expect((await readJob(h.db, 1))?.state).toBe("running")
  expect((await send("reconcile", "ok")).status).toBe(200)
  expect((await readJob(h.db, 1))?.history).toMatchObject([{ runId, status: "ok" }])
  expect((await send("private-job", "ok")).status).toBe(200)
  expect((await readJob(h.db, 2))?.history).toEqual([])
})
