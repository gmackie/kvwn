import { expect, it } from "vitest"
import { gzipJson } from "../src/gzip.ts"
import worker from "../src/index.ts"
import { updateIncident } from "../src/incidents.ts"
import { recordChange } from "../src/releases.ts"
import { makeHarness } from "./harness.ts"

it("ranks the change linked to the alert and exports only evidence from the incident environment", async () => {
  const h = makeHarness()
  h.db.raw.exec("UPDATE projects SET app_slug = 'fixture-app' WHERE id = 8")
  const now = Date.now()
  const env = { ...h.env, ADMIN_TOKEN: "test-admin" }
  const call = (path: string) => worker.fetch(new Request(`https://station.invalid${path}`, {
    headers: { authorization: "Bearer test-admin" },
  }), env, h.ctx)
  const deployment = await recordChange(h.db, {
    projectId: 7, environment: "production", kind: "deploy", release: "bad-release", source: "forgegraph",
    externalId: "39ce5478-36d9-446f-a3ef-116bc83bef41", occurredAt: now - 33 * 60_000,
  })
  await recordChange(h.db, {
    projectId: 8, environment: "production", kind: "deploy", release: "other-release", source: "forgegraph",
    externalId: "39ce5478-36d9-446f-a3ef-116bc83bef42", occurredAt: now - 120_000,
  })
  h.db.raw.prepare(`
    INSERT INTO alert_outbox (id, app_slug, environment, kind, reference, created_at)
    VALUES (?, 'fixture-app', 'production', 'change.error-spike', '11 reports after bad-release', ?)
  `).run(`change.error-spike/${deployment!.change.id}`, now - 60_000)
  const { id } = h.db.rows<{ id: number }>("SELECT id FROM incidents")[0]!
  await updateIncident(h.db, id, "acknowledge", "", "operator", now - 45_000)
  await updateIncident(h.db, id, "resolve", "Rolled back.", "operator", now - 15_000)
  const issue = "a".repeat(16)
  h.db.raw.prepare(`
    INSERT INTO issues (project_id,id,title,type,value,level,platform,first_seen,last_seen,events)
    VALUES (7,?,'Error: checkout','Error','checkout','error','javascript',?,?,2)
  `).run(issue, now - 40_000, now - 30_000)
  h.db.raw.prepare(`
    INSERT INTO issue_environments (project_id,issue_id,environment,first_seen,last_seen,events)
    VALUES (7,?,'production',?,?,1)
  `).run(issue, now - 40_000, now - 40_000)
  for (const [environment, id, time] of [
    ["production", "b".repeat(32), now - 40_000],
    ["staging", "c".repeat(32), now - 30_000],
  ] as const) {
    await h.bucket.put(id, await gzipJson({
      event_id: id, environment, exception: { values: [{ type: "Error", value: "checkout",
        stacktrace: { frames: [{ filename: `${environment}.js`, lineno: 17, colno: 5, function: "run" }] },
      }] },
    }))
    h.db.raw.prepare(`
      INSERT INTO events (project_id,event_id,issue_id,timestamp,received_at,level,environment,title,object_key,bytes)
      VALUES (7,?,?,?,?, 'error',?, 'checkout',?, 1)
    `).run(id, issue, time, time, environment, id)
  }
  const bundle = await call(`/v1/incidents/${id}/bundle`)
  expect(bundle.status).toBe(200)
  const result = await bundle.json() as Awaited<ReturnType<typeof import("../src/api.ts").incidentBundle>>
  expect(result.incident.changes.map(({ release, linkedToAlert }) => [release, linkedToAlert])).toEqual([
    ["bad-release", true], ["other-release", false],
  ])
  expect(result.timings).toEqual({ timeToAcknowledgeMs: 15_000, timeToResolveMs: 45_000 })
  expect(result.stacks.map(({ eventId, frames }) => [eventId, frames[0]?.filename, frames[0]?.line])).toEqual([
    ["b".repeat(32), "production.js", 17],
  ])
  const review = await call(`/v1/incidents/${id}/review`)
  expect(review.status).toBe(200)
  const draft = await review.json() as { markdown: string }
  expect(draft.markdown).toContain("Rolled back.")
})
