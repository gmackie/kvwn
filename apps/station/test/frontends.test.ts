import { expect, it } from "vitest"
import worker from "../src/index.ts"
import { makeHarness } from "./harness.ts"

it("gates the dashboard on the runtime Access context and the expected audience", async () => {
  const h = makeHarness()
  const env = { ...h.env, DASHBOARD_AUD: "station-audience" }
  const fakeHeader = new Request("https://station.invalid/app", {
    headers: { "cf-access-jwt-assertion": "unverified-header" },
  })
  expect((await worker.fetch(fakeHeader, env, h.ctx)).status).toBe(401)
  const ctx = {
    ...h.ctx,
    access: {
      aud: "station-audience",
      getIdentity: async () => ({ email: "operator@example.invalid" }),
    },
  }
  const good = await worker.fetch(fakeHeader, env, ctx)
  expect(good.status).toBe(200)
  expect(good.headers.get("cache-control")).toBe("no-store")
  expect(await good.text()).toContain("fixture-app")
  const wrongAudience = { ...ctx, access: { ...ctx.access, aud: "other-audience" } }
  expect((await worker.fetch(fakeHeader, env, wrongAudience)).status).toBe(401)
  const serviceIdentity = {
    ...ctx,
    access: {
      ...ctx.access,
      getIdentity: async () => ({ email: "operator@example.invalid", service_token_status: true }),
    },
  }
  expect((await worker.fetch(fakeHeader, env, serviceIdentity)).status).toBe(403)
})

it("exposes the fleet through authenticated MCP without accepting arbitrary API paths", async () => {
  const h = makeHarness()
  const env = { ...h.env, ADMIN_TOKEN: "station-token" }
  const send = (params: object, auth = true) =>
    worker.fetch(
      new Request("https://station.invalid/mcp", {
        method: "POST",
        headers: auth ? { authorization: "Bearer station-token" } : {},
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params }),
      }),
      env,
      h.ctx,
    )
  expect((await send({ name: "fleet_status" }, false)).status).toBe(401)
  const result = await send({ name: "fleet_status" })
  expect(result.status).toBe(200)
  expect(await result.json()).toMatchObject({
    result: { structuredContent: { data: [{ slug: "fixture-app" }, { slug: "other-app" }] } },
  })
  const unknown = await send({ name: "/v1/tokens" })
  expect(await unknown.json()).toMatchObject({ error: { code: -32602 } })
  const outside = await send({ name: "get_issue", arguments: { project: "..", id: "tokens" } })
  expect(await outside.json()).toMatchObject({ error: { code: -32602 } })
})

it("applies API scope restrictions to MCP triage", async () => {
  const h = makeHarness()
  const env = { ...h.env, ADMIN_TOKEN: "station-token" }
  const mint = await worker.fetch(
    new Request("https://station.invalid/v1/tokens", {
      method: "POST",
      headers: { authorization: "Bearer station-token" },
      body: JSON.stringify({ name: "mcp reader", scope: "read" }),
    }),
    env,
    h.ctx,
  )
  expect(mint.status).toBe(201)
  const { token } = (await mint.json()) as { token: string }
  const result = await worker.fetch(
    new Request("https://station.invalid/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "resolve_issue", arguments: { project: "7", id: "abcdef" } },
      }),
    }),
    env,
    h.ctx,
  )
  expect(await result.json()).toMatchObject({
    result: { isError: true, structuredContent: { data: { error: "this needs a token with write scope" } } },
  })
})
