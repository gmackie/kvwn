import { expect, it } from "vitest"
import worker from "../src/index.ts"
import { envelope, errorEvent, KEY, makeHarness, post } from "./harness.ts"

it("maps a stored JS event by debug ID or release path without regrouping it", async () => {
  const h = makeHarness()
  const env = { ...h.env, ADMIN_TOKEN: "station-token" }
  const debugId = "78ef747f-9bc5-4668-9f9d-7e043815578d"
  const release = "fixture-app@1.4.2"
  const file = "https://example.invalid/assets/bundle.js"
  const report = errorEvent("Testing original frame", "a", {
    exception: { values: [{
      type: "Error",
      value: "Testing original frame",
      stacktrace: { frames: [{ filename: file, function: "a", lineno: 1, colno: 1 }] },
    }] },
    debug_meta: { images: [{ debug_id: debugId, code_file: file, type: "sourcemap" }] },
  })
  const accepted = await worker.fetch(
    post(`/api/7/envelope/?sentry_key=${KEY}`, envelope([["event", report]])),
    env,
    h.ctx,
  )
  expect(accepted.status).toBe(200)
  const { id } = (await accepted.json()) as { id: string }
  await h.ctx.settle()
  await worker.queue(h.queue.drain(), env)
  const call = (url: string, options: RequestInit = {}, token = "station-token") =>
    worker.fetch(new Request(`https://station.invalid${url}`, {
      ...options,
      headers: { authorization: `Bearer ${token}` },
    }), env, h.ctx)
  const read = async () => (await call(`/v1/events/7/${id}`)).json()
  const original = await read()
  expect(original).not.toHaveProperty("symbolicatedFrames")

  const createToken = await call("/v1/tokens", {
    method: "POST", body: JSON.stringify({ name: "map upload", scope: "upload" }),
  })
  const { token } = (await createToken.json()) as { token: string }
  const upload = (path: string, map: object) =>
    call(`/v1/projects/7/sourcemaps?release=${encodeURIComponent(release)}&path=${path}`, {
      method: "PUT", body: JSON.stringify(map),
    }, token)
  const map = {
    version: 3, names: ["renderHome"], sources: ["src/home.ts"], mappings: "AAAAA",
  }
  expect((await upload("assets/bundle.js", map)).status).toBe(200)
  const mapped = await read()
  expect(mapped).toMatchObject({
    issueId: (original as { issueId: string }).issueId,
    symbolicatedFrames: [{
      frame: 0, filename: "src/home.ts", function: "renderHome", line: 1, column: 1,
    }],
  })
  expect((await upload("hashed.js", { ...map, debug_id: debugId, sources: ["src/correct.ts"] })).status).toBe(200)
  expect(await read()).toMatchObject({
    symbolicatedFrames: [{ filename: "src/correct.ts" }],
  })
  expect((await call("/v1/projects/7/sourcemaps", {}, token)).status).toBe(403)
})
