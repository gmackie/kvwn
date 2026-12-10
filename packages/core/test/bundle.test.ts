import { existsSync, mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { NodeFileSystem, NodePath } from "@effect/platform-node"
import { Effect, Layer } from "effect"
import { describe, expect, it } from "vitest"
import {
  Bundle,
  type BundleModel,
  layerBundle,
  renderReadme,
  suggestChecks,
} from "../src/bundle/index.ts"
import { Telemetry, type TelemetryShape } from "../src/cloudflare/telemetry.ts"
import { layerWorkers } from "../src/cloudflare/workers.ts"
import type { Invocation } from "../src/model/invocation.ts"
import { SourceResolver, type SourceResolverShape } from "../src/source/resolver.ts"
import { extractSnippet } from "../src/source/snippets.ts"
import { SourceMapIndex } from "../src/source/sourcemap.ts"
import { fixtureLayer, loadFixture } from "./helpers.ts"

const inv = (over: Partial<Invocation>): Invocation => ({
  requestId: "req1",
  timestamp: "2026-09-09T14:00:00.000Z",
  worker: "example-store-web",
  versionId: "a1101024-0000-4000-8000-000000000001",
  trigger: { type: "fetch", method: "POST", url: "https://x/api/book", path: "/api/book" },
  outcome: "exception",
  status: 500,
  colo: "SEA",
  durationMs: 812,
  cpuTimeMs: 41,
  wallTimeMs: 812,
  logs: [{ level: "error", timestamp: "2026-09-09T14:00:00.100Z", message: ["D1 query failed"] }],
  exceptions: [
    {
      name: "Error",
      message: "D1_ERROR: no such table: bookings",
      stack: "Error: D1_ERROR\n    at book (worker.js:10:5)",
      frames: [
        {
          raw: "at book (worker.js:10:5)",
          file: "worker.js",
          line: 10,
          column: 5,
          fn: "book",
          resolved: false,
        },
      ],
    },
  ],
  source: "observability",
  ...over,
})

const telemetryStub = (invocations: ReadonlyArray<Invocation>): Layer.Layer<Telemetry> =>
  Layer.succeed(Telemetry, {
    events: () => Effect.succeed({ invocations }),
    errorGroups: () =>
      Effect.succeed([
        {
          message: "D1_ERROR: no such table: bookings",
          count: 7,
          firstSeen: "2026-09-09T13:50:00.000Z",
          lastSeen: "2026-09-09T14:00:00.000Z",
          sampleRequestIds: ["req1"],
          sample: invocations[0],
          timesKnown: true,
        },
      ]),
    fleetStats: () => Effect.succeed(new Map()),
  } satisfies TelemetryShape)

const resolverStub = (localPath: string | undefined): Layer.Layer<SourceResolver> =>
  Layer.succeed(SourceResolver, {
    index: () =>
      Effect.succeed({ index: SourceMapIndex.fromMaps([]), source: "none" as const, localPath }),
    resolve: (_w, frames) =>
      Effect.succeed({
        source: "local" as const,
        localPath,
        repo: localPath
          ? { path: localPath, branch: "main", head: "abc123def", dirty: false }
          : undefined,
        frames: frames.map((f) => ({
          ...f,
          file: "src/server/booking.ts",
          line: 88,
          column: 12,
          resolved: true,
          localFile: localPath ? `${localPath}/src/server/booking.ts` : undefined,
          snippet: extractSnippet("a\nb\nc\nd\ne", 3, 1),
        })),
      }),
  } satisfies SourceResolverShape)

const layerFor = async (dir: string | undefined, invocations = [inv({})]) =>
  layerBundle.pipe(
    Layer.provide(layerWorkers),
    Layer.provide(telemetryStub(invocations)),
    Layer.provide(resolverStub(dir)),
    Layer.provide(
      fixtureLayer({
        "GET /workers/scripts/example-store-web/settings": await loadFixture("settings"),
        "GET /workers/scripts/example-store-web/deployments": await loadFixture("deployments"),
        "GET /workers/scripts/example-store-web/versions": await loadFixture("versions"),
      }),
    ),
    Layer.provide(Layer.mergeAll(NodeFileSystem.layer, NodePath.layer)),
  )

describe("Bundle.build", () => {
  it("writes the bundle directory with README, json files, jsonl and source snippets", async () => {
    const out = mkdtempSync(join(tmpdir(), "kvwn-bundle-"))
    const repo = mkdtempSync(join(tmpdir(), "kvwn-repo-"))
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* (yield* Bundle).build({
          worker: "example-store-web",
          from: Date.parse("2026-09-09T13:30:00Z"),
          to: Date.parse("2026-09-09T14:05:00Z"),
          status: "error",
          outDir: out,
        })
      }).pipe(Effect.provide(await layerFor(repo))),
    )
    expect(result.dir).toBe(out)
    for (const f of [
      "README.md",
      "worker.json",
      "deploys.json",
      "errors.json",
      "invocations.jsonl",
      "repo.json",
    ]) {
      expect(existsSync(join(out, f)), f).toBe(true)
    }
    const readme = readFileSync(join(out, "README.md"), "utf8")
    expect(readme).toContain("# kvwn bundle: example-store-web")
    expect(readme).toContain("D1_ERROR: no such table: bookings")
    expect(readme).toContain("src/server/booking.ts:88")
    expect(readme).toContain("Suggested first checks")
    const worker = JSON.parse(readFileSync(join(out, "worker.json"), "utf8"))
    expect(worker.bindings.find((b: { name: string }) => b.name === "PAYMENTS_API_TOKEN")).toEqual({
      name: "PAYMENTS_API_TOKEN",
      type: "secret_text",
    })
    const lines = readFileSync(join(out, "invocations.jsonl"), "utf8").trim().split("\n")
    expect(lines).toHaveLength(1)
    const first = JSON.parse(lines[0]!)
    expect(first.exceptions[0].frames[0]).toMatchObject({
      file: "src/server/booking.ts",
      line: 88,
      resolved: true,
    })
    expect(first.exceptions[0].frames[0].snippetPath).toBe("source/src/server/booking.ts.88.txt")
    expect(existsSync(join(out, "source/src/server/booking.ts.88.txt"))).toBe(true)
    const repoJson = JSON.parse(readFileSync(join(out, "repo.json"), "utf8"))
    expect(repoJson).toMatchObject({
      localPath: repo,
      branch: "main",
      head: "abc123def",
      dirty: false,
      sourcemaps: "local",
    })
    expect(result.stats).toMatchObject({ invocations: 1, errorGroups: 1, resolvedFrames: 1 })
  })

  it("uses ~/.kvwn/bundles/<worker>/<timestamp> when no outDir is given", async () => {
    const home = mkdtempSync(join(tmpdir(), "kvwn-home-"))
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* (yield* Bundle).build({
          worker: "example-store-web",
          from: 0,
          to: 1,
          bundlesRoot: join(home, "bundles"),
        })
      }).pipe(Effect.provide(await layerFor(undefined))),
    )
    expect(result.dir.startsWith(join(home, "bundles", "example-store-web/"))).toBe(true)
    expect(existsSync(join(result.dir, "README.md"))).toBe(true)
  })
})

describe("suggestChecks", () => {
  const base: BundleModel = {
    worker: "w",
    window: { from: "2026-09-09T13:00:00.000Z", to: "2026-09-09T14:00:00.000Z" },
    filters: {},
    settings: {
      compatibilityDate: "2026-01-01",
      compatibilityFlags: [],
      usageModel: undefined,
      logpush: false,
      tailConsumers: [],
      bindings: [],
      observability: { enabled: true, headSamplingRate: 1 },
      placement: {},
      annotations: {},
    },
    deployments: [],
    versions: [],
    errorGroups: [],
    invocations: [],
    repo: undefined,
    sourcemaps: "none",
  }
  it("flags a deploy inside the window", () => {
    const checks = suggestChecks({
      ...base,
      deployments: [
        {
          id: "d1",
          source: "wrangler",
          strategy: "percentage",
          authorEmail: undefined,
          triggeredBy: "deployment",
          createdOn: "2026-09-09T13:30:00.000Z",
          versions: [{ versionId: "v2", percentage: 100 }],
        },
      ],
    })
    expect(checks.some((c) => c.includes("deploy") && c.includes("13:30"))).toBe(true)
  })
  it("flags an error group that started after a version", () => {
    const checks = suggestChecks({
      ...base,
      deployments: [
        {
          id: "d1",
          source: "wrangler",
          strategy: "percentage",
          authorEmail: undefined,
          triggeredBy: "deployment",
          createdOn: "2026-09-09T13:30:00.000Z",
          versions: [{ versionId: "v2", percentage: 100 }],
        },
      ],
      errorGroups: [
        {
          message: "boom",
          count: 3,
          firstSeen: "2026-09-09T13:31:00.000Z",
          lastSeen: "2026-09-09T13:59:00.000Z",
          sampleRequestIds: [],
          timesKnown: true,
        },
      ],
    })
    expect(checks.some((c) => c.includes("boom") && c.includes("v2"))).toBe(true)
  })
  it("flags one path or one colo dominating failures and CPU limit outcomes", () => {
    const failing = (over: Partial<Invocation>) => inv({ outcome: "exceededCpu", ...over })
    const checks = suggestChecks({
      ...base,
      invocations: [
        failing({ requestId: "1" }),
        failing({ requestId: "2" }),
        failing({ requestId: "3", colo: "LHR" }),
      ],
    })
    expect(checks.some((c) => c.includes("/api/book"))).toBe(true)
    expect(checks.some((c) => c.includes("SEA"))).toBe(true)
    expect(checks.some((c) => c.toLowerCase().includes("cpu"))).toBe(true)
  })
  it("returns a fallback when nothing stands out", () => {
    expect(suggestChecks(base)).toHaveLength(1)
  })
})

describe("renderReadme", () => {
  it("warns about sensitive content and lists files", () => {
    const md = renderReadme({
      worker: "w",
      window: { from: "a", to: "b" },
      filters: { status: "error" },
      settings: undefined,
      deployments: [],
      versions: [],
      errorGroups: [],
      invocations: [],
      repo: undefined,
      sourcemaps: "none",
    })
    expect(md).toContain("may contain sensitive")
    expect(md).toContain("invocations.jsonl")
    expect(md).toContain("status=error")
  })
})
