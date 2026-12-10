import { afterEach, expect, it, vi } from "vitest"
import worker from "../src/index.ts"
import { makeHarness } from "./harness.ts"

const minute = 60_000
const now = Date.UTC(2026, 11, 9, 4, 12)

afterEach(() => vi.useRealTimers())

it("reports monitoring readiness after a healthy cron and turns stale if cron stops", async () => {
  vi.useFakeTimers({ toFake: ["Date"] })
  vi.setSystemTime(now)
  const { env, ctx } = makeHarness()
  const ready = () => worker.fetch(new Request("https://station.invalid/health/ready"), env, ctx)
  expect((await ready()).status).toBe(503)
  await worker.scheduled({ scheduledTime: now }, env)
  await worker.scheduled({ scheduledTime: now - minute }, env)
  const healthy = await ready()
  expect(healthy.status).toBe(200)
  expect(await healthy.json()).toEqual({ ok: true, lastCheckAt: now })
  expect(healthy.headers.get("cache-control")).toBe("no-store")

  vi.setSystemTime(now + 6 * minute)
  expect((await ready()).status).toBe(503)
  expect((await worker.fetch(new Request("https://station.invalid/health"), env, ctx)).status).toBe(200)
})
