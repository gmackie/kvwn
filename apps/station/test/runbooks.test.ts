import { expect, it } from "vitest"
import worker from "../src/index.ts"
import { openIncident } from "../src/incidents.ts"
import { recordChange } from "../src/releases.ts"
import { makeHarness } from "./harness.ts"

it("keeps runbook edits scoped to admin tokens and returns environment-specific incident guidance", async () => {
  const h = makeHarness()
  const env = { ...h.env, ADMIN_TOKEN: "root-token" }
  const now = Date.now()
  h.db.raw.exec("INSERT INTO app_environments (app_slug, environment) VALUES ('fixture-app', 'staging')")
  const call = (method: string, path: string, token: string, body?: object) =>
    worker.fetch(new Request(`https://station.invalid${path}`, {
      method, headers: { authorization: `Bearer ${token}` }, body: body ? JSON.stringify(body) : null,
    }), env, h.ctx)
  const reader = await (await call("POST", "/v1/tokens", "root-token", { name: "read", scope: "read" })).json() as { token: string }
  const route = "/v1/apps/fixture-app/runbook?environment=production"
  const body = { instructions: "Inspect the origin.\nCompare the last deploy with the baseline." }
  expect((await call("PUT", route, reader.token, body)).status).toBe(403)
  expect((await call("PUT", route, "root-token", body)).status).toBe(200)

  const deployed = "39ce5478-36d9-446f-a3ef-116bc83bef41"
  await recordChange(h.db, {
    projectId: 7, environment: "production", kind: "deploy", release: "current", source: "forgegraph",
    externalId: deployed, occurredAt: now - 60_000,
  })
  for (const environment of ["production", "staging"]) {
    const incident = await openIncident(h.db, { app: "fixture-app", environment, severity: 2, title: "Origin failures" }, "operator", now)
    const details = await (await call("GET", `/v1/incidents/${incident?.id}`, reader.token)).json()
    if (environment === "production") {
      expect(details).toMatchObject({
        runbook: { ...body, app: "fixture-app", environment: "production", updatedBy: "station admin" },
        rollback: { command: `forge deploy rollback ${deployed}`, release: "current" },
      })
    } else expect(details).toMatchObject({ runbook: null, rollback: null })
  }
})
