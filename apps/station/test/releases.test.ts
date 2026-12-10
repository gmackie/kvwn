import { expect, it } from "vitest"
import worker from "../src/index.ts"
import { alertReleaseHealth } from "../src/releases.ts"
import { envelope, KEY, makeHarness, post } from "./harness.ts"

it("reports pinned session health and per-service adoption from SDK envelopes", async () => {
  const h = makeHarness()
  const env = { ...h.env, ADMIN_TOKEN: "station-token" }
  const headers = { authorization: "Bearer station-token" }
  const started = new Date(Date.now() - 3_600_000).toISOString()
  const response = await worker.fetch(
    post(
      `/api/7/envelope/?sentry_key=${KEY}`,
      envelope([
        ["sessions", {
          attrs: { release: "2.1.0", environment: "staging" },
          aggregates: [{ started, exited: 59, crashed: 1 }],
        }],
        ["sessions", {
          attrs: { release: "2.0.0", environment: "production" },
          aggregates: [{ started, exited: 40 }],
        }],
      ]),
    ),
    env,
    h.ctx,
  )
  expect(response.status).toBe(200)
  const releases = async (params: string) =>
    (await worker.fetch(new Request(`https://station.invalid/v1/releases?${params}`, { headers }), env, h.ctx)).json()
  expect(await releases("app=fixture-app&environment=production")).toEqual([
    expect.objectContaining({ release: "2.0.0", started: 40, crashed: 0, crashFreeRate: 1, adoption: 0.4 }),
    expect.objectContaining({
      release: "2.1.0",
      started: 60,
      crashed: 1,
      crashFreeRate: 59 / 60,
      adoption: 0.6,
    }),
  ])
  expect(await releases("app=fixture-app&environment=staging")).toEqual([])

  h.db.raw.exec("UPDATE projects SET platform = 'react-native' WHERE id = 7")
  const now = Date.now()
  await alertReleaseHealth(h.db, now)
  await alertReleaseHealth(h.db, now)
  expect(h.db.rows("SELECT kind, reference FROM alert_outbox")).toEqual([
    { kind: "release.crash-free", reference: "fixture-app/2.1.0" },
  ])
})

it("accepts idempotent change reports with an upload token and scopes its reads", async () => {
  const h = makeHarness()
  const env = { ...h.env, ADMIN_TOKEN: "station-token" }
  const call = (path: string, token: string, body?: object) =>
    worker.fetch(
      new Request(`https://station.invalid${path}`, {
        method: body ? "POST" : "GET",
        headers: { authorization: `Bearer ${token}` },
        ...(body ? { body: JSON.stringify(body) } : {}),
      }),
      env,
      h.ctx,
    )
  const newToken = await call("/v1/tokens", "station-token", { name: "CI", scope: "upload" })
  const { token } = (await newToken.json()) as { token: string }
  const input = {
    project: "fixture-app",
    release: "2.2.0",
    kind: "deploy",
    source: "forgegraph",
    externalId: "deploy-12",
  }
  const created = await call("/v1/changes", token, input)
  const replay = await call("/v1/changes", token, input)
  expect(created.status).toBe(201)
  expect(replay.status).toBe(200)
  expect(await replay.json()).toEqual(await created.json())
  expect((await call("/v1/changes", token, { ...input, release: "2.3.0" })).status).toBe(409)
  expect((await call("/v1/changes", token)).status).toBe(403)
  expect((await call("/v1/issues", token)).status).toBe(403)
  const health = await call("/v1/releases?app=fixture-app", "station-token")
  expect(await health.json()).toMatchObject([
    { release: "2.2.0", lastChangedAt: expect.any(Number), started: 0, crashFreeRate: null },
  ])
})
