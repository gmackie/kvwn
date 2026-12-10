import { Effect, Layer } from "effect"
import { describe, expect, it } from "vitest"
import { layerWorkers, Workers } from "../src/cloudflare/workers.ts"
import { fixtureLayer, loadFixture } from "./helpers.ts"

const layerFor = async (extra: Record<string, { status?: number; body: unknown }> = {}) =>
  layerWorkers.pipe(
    Layer.provide(
      fixtureLayer({
        "GET /workers/scripts": await loadFixture("scripts"),
        "GET /workers/scripts/example-store-web/settings": await loadFixture("settings"),
        "GET /workers/scripts/example-store-web/deployments": await loadFixture("deployments"),
        "GET /workers/scripts/example-store-web/versions": await loadFixture("versions"),
        ...extra,
      }),
    ),
  )

const run = async <A, E>(
  layer: Layer.Layer<Workers, E>,
  f: (w: Workers["Service"]) => Effect.Effect<A, E>,
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      return yield* f(yield* Workers)
    }).pipe(Effect.provide(layer)),
  )

describe("Workers", () => {
  it("lists scripts as normalized summaries", async () => {
    const list = await run(await layerFor(), (w) => w.list)
    expect(list.length).toBe(6)
    const first = list[0]!
    expect(first.name).toBe("example-store-web")
    expect(first.createdOn).toBe("2026-02-01T12:00:00.000000Z")
    expect(first.compatibilityDate).toBe("2026-02-24")
    expect(first.compatibilityFlags).toEqual(["nodejs_compat"])
    expect(first.handlers).toEqual(["fetch"])
    expect(first.hasAssets).toBe(true)
  })

  it("reads settings with bindings, secrets reduced to name+type", async () => {
    const s = await run(await layerFor(), (w) => w.settings("example-store-web"))
    expect(s.compatibilityDate).toBe("2026-02-24")
    const secret = s.bindings.find((b) => b.name === "PAYMENTS_API_TOKEN")
    expect(secret).toEqual({ name: "PAYMENTS_API_TOKEN", type: "secret_text" })
    const plain = s.bindings.find((b) => b.name === "APP_NAME")
    expect(plain).toMatchObject({ name: "APP_NAME", type: "plain_text", text: "example-store" })
    const hd = s.bindings.find((b) => b.name === "HYPERDRIVE")
    expect(hd).toMatchObject({ type: "hyperdrive", id: "00000000000000000000000000000036" })
    expect(s.observability.enabled).toBe(false)
  })

  it("detects observability enabled from settings", async () => {
    const base = await loadFixture("settings")
    const body = structuredClone(base.body) as { result: Record<string, unknown> }
    body.result.observability = { enabled: true, head_sampling_rate: 1 }
    const s = await run(
      await layerFor({ "GET /workers/scripts/example-store-web/settings": { body } }),
      (w) => w.settings("example-store-web"),
    )
    expect(s.observability).toEqual({ enabled: true, headSamplingRate: 1 })
  })

  it("lists deployments with version rollout", async () => {
    const d = await run(await layerFor(), (w) => w.deployments("example-store-web"))
    expect(d.length).toBe(4)
    expect(d[0]).toMatchObject({
      id: "a1101018-0000-4000-8000-000000000001",
      source: "wrangler",
      createdOn: "2026-02-17T12:00:00.000000Z",
      triggeredBy: "secret",
      versions: [{ versionId: "a1101024-0000-4000-8000-000000000001", percentage: 100 }],
    })
  })

  it("lists versions with number and author", async () => {
    const v = await run(await layerFor(), (w) => w.versions("example-store-web"))
    expect(v[0]).toMatchObject({
      id: "a1101024-0000-4000-8000-000000000001",
      number: 179,
      createdOn: "2026-02-17T12:00:00.000000Z",
      authorEmail: "redacted@example.com",
      triggeredBy: "secret",
    })
  })

  it("surfaces a 404 as CloudflareApiError", async () => {
    const err = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* (yield* Workers).settings("nope")
      }).pipe(Effect.flip, Effect.provide(await layerFor())),
    )
    expect(err._tag).toBe("CloudflareApiError")
  })
})
