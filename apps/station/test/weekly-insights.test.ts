import { afterEach, expect, it, vi } from "vitest"
import worker from "../src/index.ts"
import { makeHarness } from "./harness.ts"

const monday = Date.UTC(2026, 11, 14, 14)
const hour = 3_600_000

afterEach(() => vi.useRealTimers())

it("emails one weekly fleet summary with current production findings and recent closures", async () => {
  vi.useFakeTimers({ toFake: ["Date"] })
  vi.setSystemTime(monday + 423)
  const h = makeHarness()
  h.db.raw.exec(`
    UPDATE insight_evaluation SET completed_at = ${monday + 423} WHERE id = 1;
    INSERT INTO app_environments (app_slug, environment) VALUES ('fixture-app', 'staging');
    INSERT INTO insights (id, app_slug, environment, kind, subject, title, evidence, opened_at, last_seen_at, closed_at)
    VALUES
      ('prod-active','fixture-app','production','coverage','api','Waiting for telemetry','No events',0,${monday},NULL),
      ('prod-closed','fixture-app','production','objective','web','Old outage','Recovered',0,0,${monday - hour}),
      ('stage','fixture-app','staging','objective','web','Staging-only finding','Staging',0,${monday},NULL);
  `)
  const send = vi.fn(async (_mail: { text: string }) => undefined)
  const env = { ...h.env, EMAIL: { send }, ALERT_FROM: "alerts@example.invalid", ALERT_TO: "operator@example.invalid",
    STATION_URL: "https://station.invalid" }
  await worker.scheduled({ scheduledTime: monday + 423 }, env)
  await worker.scheduled({ scheduledTime: monday + hour + 423 }, env)

  expect(send).toHaveBeenCalledOnce()
  expect(send).toHaveBeenCalledWith(expect.objectContaining({
    subject: "KVWN weekly insights",
    text: expect.stringContaining("1 open production finding"),
  }))
  const mail = send.mock.calls[0]?.[0]
  expect(mail).toBeDefined()
  expect(mail?.text).toContain("1 closed in the last seven days")
  expect(mail?.text).toContain("fixture-app/api · Waiting for telemetry")
  expect(mail?.text).toContain("/app/insights/active")
  expect(mail?.text).not.toContain("Staging-only")
  expect(h.db.rows("SELECT kind FROM alert_outbox")).toEqual([{ kind: "insight.weekly" }])
})
