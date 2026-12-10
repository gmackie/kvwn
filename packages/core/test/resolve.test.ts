import { Effect, Layer } from "effect"
import { describe, expect, it } from "vitest"
import { layerWorkers, Workers } from "../src/cloudflare/workers.ts"
import { resolveWorker, resolveWorkerName } from "../src/resolve.ts"
import { fixtureLayer, loadFixture } from "./helpers.ts"

const names = ["example-store-web", "example-store-api", "demo-shop", "forge-hub", "forge-edge", "kumo"]

describe("resolveWorkerName", () => {
  it("prefers an exact match even when it is a prefix of others", () => {
    expect(resolveWorkerName("demo-shop", names)).toEqual({ _tag: "Success", name: "demo-shop" })
    expect(resolveWorkerName("forge-hub", ["forge-hub", "forge-hub-2"])).toEqual({
      _tag: "Success",
      name: "forge-hub",
    })
  })

  it("resolves a unique prefix", () => {
    expect(resolveWorkerName("demo-s", names)).toEqual({ _tag: "Success", name: "demo-shop" })
  })

  it("resolves a unique case-insensitive substring", () => {
    expect(resolveWorkerName("SHOP", names)).toEqual({ _tag: "Success", name: "demo-shop" })
    expect(resolveWorkerName("hub", names)).toEqual({ _tag: "Success", name: "forge-hub" })
  })

  it("fails with all substring matches when ambiguous", () => {
    const r = resolveWorkerName("forge", names)
    expect(r._tag).toBe("Failure")
    if (r._tag === "Failure") {
      expect(r.error.name).toBe("forge")
      expect(r.error.candidates).toEqual(["forge-hub", "forge-edge"])
    }
  })

  it("fails with the closest names when nothing matches", () => {
    const r = resolveWorkerName("demo-shoop", names)
    expect(r._tag).toBe("Failure")
    if (r._tag === "Failure") {
      expect(r.error.candidates[0]).toBe("demo-shop")
      expect(r.error.candidates.length).toBeLessThanOrEqual(5)
    }
  })
})

describe("resolveWorker", () => {
  it("resolves against Workers.list", async () => {
    const layer = layerWorkers.pipe(
      Layer.provide(fixtureLayer({ "GET /workers/scripts": await loadFixture("scripts") })),
    )
    const name = await Effect.runPromise(resolveWorker("example-store-w").pipe(Effect.provide(layer)))
    expect(name).toBe("example-store-web")
    const err = await Effect.runPromise(
      resolveWorker("zzz-nope").pipe(Effect.flip, Effect.provide(layer)),
    )
    expect(err._tag).toBe("WorkerNotFound")
    void Workers
  })
})

describe("resolveWorker without a listing", () => {
  it("uses the name as given when the client cannot list workers", async () => {
    const { Effect, Layer } = await import("effect")
    const { Workers } = await import("../src/cloudflare/workers.ts")
    const { CloudflareApiError } = await import("../src/errors.ts")
    const { resolveWorker } = await import("../src/resolve.ts")
    const unavailable = Layer.succeed(Workers, {
      list: Effect.fail(
        new CloudflareApiError({
          status: 501,
          message: "listing not implemented by this client",
          endpoint: "/workers/scripts",
        }),
      ),
      settings: () => Effect.die("unused"),
      deployments: () => Effect.die("unused"),
      versions: () => Effect.die("unused"),
    })
    const name = await Effect.runPromise(resolveWorker("demo-shop").pipe(Effect.provide(unavailable)))
    expect(name).toBe("demo-shop")
  })

  it("still reports other listing failures", async () => {
    const { Effect, Layer } = await import("effect")
    const { Workers } = await import("../src/cloudflare/workers.ts")
    const { CloudflareApiError } = await import("../src/errors.ts")
    const { resolveWorker } = await import("../src/resolve.ts")
    const broken = Layer.succeed(Workers, {
      list: Effect.fail(
        new CloudflareApiError({
          status: 403,
          code: 10000,
          message: "Authentication error",
          endpoint: "/workers/scripts",
        }),
      ),
      settings: () => Effect.die("unused"),
      deployments: () => Effect.die("unused"),
      versions: () => Effect.die("unused"),
    })
    const err = await Effect.runPromise(
      resolveWorker("demo-shop").pipe(Effect.flip, Effect.provide(broken)),
    )
    expect(err._tag).toBe("CloudflareApiError")
  })
})
