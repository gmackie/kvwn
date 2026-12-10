import { NodeFileSystem, NodePath } from "@effect/platform-node"
import { Effect, Layer } from "effect"
import { describe, expect, it } from "vitest"
import { Bundle, layerBundle } from "../src/bundle/index.ts"
import { Telemetry, type TelemetryShape } from "../src/cloudflare/telemetry.ts"
import { layerWorkers } from "../src/cloudflare/workers.ts"
import { SourceResolver, type SourceResolverShape } from "../src/source/resolver.ts"
import { SourceMapIndex } from "../src/source/sourcemap.ts"
import { fixtureLayer, loadFixture } from "./helpers.ts"

describe("Bundle.build write failures", () => {
  it("fails with a typed BundleWriteError instead of a defect when the output dir is not writable", async () => {
    const layer = layerBundle.pipe(
      Layer.provide(layerWorkers),
      Layer.provide(
        Layer.succeed(Telemetry, {
          events: () => Effect.succeed({ invocations: [] }),
          errorGroups: () => Effect.succeed([]),
          fleetStats: () => Effect.succeed(new Map()),
        } satisfies TelemetryShape),
      ),
      Layer.provide(
        Layer.succeed(SourceResolver, {
          index: () =>
            Effect.succeed({
              index: SourceMapIndex.fromMaps([]),
              source: "none" as const,
              localPath: undefined,
            }),
          resolve: (_w, frames) =>
            Effect.succeed({
              frames,
              source: "none" as const,
              localPath: undefined,
              repo: undefined,
            }),
        } satisfies SourceResolverShape),
      ),
      Layer.provide(
        fixtureLayer({
          "GET /workers/scripts/example-store-web/settings": await loadFixture("settings"),
          "GET /workers/scripts/example-store-web/deployments": await loadFixture("deployments"),
          "GET /workers/scripts/example-store-web/versions": await loadFixture("versions"),
        }),
      ),
      Layer.provide(Layer.mergeAll(NodeFileSystem.layer, NodePath.layer)),
    )
    const err = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* (yield* Bundle).build({
          worker: "example-store-web",
          from: 0,
          to: 1,
          outDir: "/dev/null/not-writable",
        })
      }).pipe(Effect.flip, Effect.provide(layer)),
    )
    expect(err._tag).toBe("BundleWriteError")
  })
})
