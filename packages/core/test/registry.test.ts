import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { NodeFileSystem, NodePath } from "@effect/platform-node"
import { Effect, Layer } from "effect"
import { describe, expect, it } from "vitest"
import { layerKvwnConfigStore } from "../src/config.ts"
import {
  buildRegistry,
  findLocalCheckouts,
  layerRegistry,
  matchWorker,
  Registry,
  type RegistryEntry,
} from "../src/registry/index.ts"
import { parseWranglerConfigNames, stripJsonComments } from "../src/registry/wrangler.ts"

describe("stripJsonComments", () => {
  it("removes // and /* */ comments but keeps strings intact", () => {
    const src = `{
  // comment
  "name": "a//b", /* block */ "x": 1,
}`
    expect(JSON.parse(stripJsonComments(src))).toEqual({ name: "a//b", x: 1 })
  })
})

describe("parseWranglerConfigNames", () => {
  it("reads name and env names from jsonc", () => {
    const src = `{ "name": "demo-shop", "env": { "beta": { "name": "demo-shop-beta" }, "production": {} } }`
    expect(parseWranglerConfigNames("wrangler.jsonc", src)).toEqual({
      name: "demo-shop",
      envNames: { beta: "demo-shop-beta", production: "demo-shop-production" },
    })
  })
  it("reads name and env names from toml", () => {
    const src = `name = "driftport"\n[env.beta]\nname = "driftport-beta"\n[env.staging]\nvars = { A = "1" }\n`
    expect(parseWranglerConfigNames("wrangler.toml", src)).toEqual({
      name: "driftport",
      envNames: { beta: "driftport-beta", staging: "driftport-staging" },
    })
  })
  it("returns undefined when there is no name", () => {
    expect(parseWranglerConfigNames("wrangler.json", `{"main":"x"}`)).toBeUndefined()
  })
})

describe("findLocalCheckouts", () => {
  it("finds the seed and worktrees for a repo, newest worktree first", async () => {
    const root = mkdtempSync(join(tmpdir(), "kvwn-reg-"))
    mkdirSync(join(root, "dev/demo-shop/apps/nextjs"), { recursive: true })
    mkdirSync(join(root, "work/demo-shop/feat-a/apps/nextjs"), { recursive: true })
    mkdirSync(join(root, "work/demo-shop/feat-b/apps/nextjs"), { recursive: true })
    writeFileSync(
      join(root, "dev/demo-shop/apps/nextjs/wrangler.jsonc"),
      `{"name":"demo-shop","env":{"beta":{"name":"demo-shop-beta"}}}`,
    )
    writeFileSync(
      join(root, "work/demo-shop/feat-a/apps/nextjs/wrangler.jsonc"),
      `{"name":"demo-shop"}`,
    )
    writeFileSync(
      join(root, "work/demo-shop/feat-b/apps/nextjs/wrangler.jsonc"),
      `{"name":"demo-shop"}`,
    )
    const layer = Layer.mergeAll(NodeFileSystem.layer, NodePath.layer)
    const found = await Effect.runPromise(
      findLocalCheckouts({
        repo: "demo-shop",
        devRoot: join(root, "dev"),
        workRoot: join(root, "work"),
      }).pipe(Effect.provide(layer)),
    )
    expect(found.map((c) => c.kind)).toEqual(["worktree", "worktree", "seed"])
    expect(found.find((c) => c.kind === "seed")?.configs).toEqual([
      {
        path: join(root, "dev/demo-shop/apps/nextjs/wrangler.jsonc"),
        name: "demo-shop",
        envNames: { beta: "demo-shop-beta" },
      },
    ])
  })
})

describe("matchWorker", () => {
  const entries: RegistryEntry[] = [
    {
      worker: "demo-shop",
      repo: "demo-shop",
      configPath: "/dev/demo-shop/apps/nextjs/wrangler.jsonc",
      localPaths: ["/dev/demo-shop"],
      env: undefined,
    },
    {
      worker: "demo-shop-beta",
      repo: "demo-shop",
      configPath: "/dev/demo-shop/apps/nextjs/wrangler.jsonc",
      localPaths: ["/dev/demo-shop"],
      env: "beta",
    },
    {
      worker: "driftport",
      repo: "driftport",
      configPath: "/dev/driftport/wrangler.toml",
      localPaths: ["/dev/driftport"],
      env: undefined,
    },
  ]
  it("matches exact worker names", () => {
    expect(matchWorker("demo-shop-beta", entries)?.env).toBe("beta")
  })
  it("falls back to stage suffix stripping for stage-suffixed names", () => {
    expect(matchWorker("demo-shop-onebox", entries)?.worker).toBe("demo-shop")
    expect(matchWorker("driftport-pr-17", entries)?.worker).toBe("driftport")
    expect(matchWorker("driftport-production-cf", entries)?.worker).toBe("driftport")
  })
  it("returns undefined for unknown workers", () => {
    expect(matchWorker("nothing", entries)).toBeUndefined()
  })
})

describe("buildRegistry", () => {
  it("joins known app→repo pairs with checkouts into one entry per worker name", () => {
    const entries = buildRegistry([{ slug: "demo-shop", repo: "demo-shop" }], {
      "demo-shop": [
        {
          kind: "seed",
          path: "/dev/demo-shop",
          configs: [
            {
              path: "/dev/demo-shop/apps/nextjs/wrangler.jsonc",
              name: "demo-shop",
              envNames: { beta: "demo-shop-beta" },
            },
          ],
        },
        {
          kind: "worktree",
          path: "/work/demo-shop/x",
          configs: [
            { path: "/work/demo-shop/x/apps/nextjs/wrangler.jsonc", name: "demo-shop", envNames: {} },
          ],
        },
      ],
    })
    expect(entries.map((e) => e.worker).sort()).toEqual(["demo-shop", "demo-shop-beta"])
    const main = entries.find((e) => e.worker === "demo-shop")!
    expect(main.localPaths).toEqual(["/dev/demo-shop", "/work/demo-shop/x"])
    expect(main.configPath).toBe("/dev/demo-shop/apps/nextjs/wrangler.jsonc")
  })
})

describe("buildRegistry repo priority", () => {
  it("prefers the repo mapped for the worker over a stray config elsewhere", () => {
    const entries = buildRegistry([{ slug: "demo-shop", repo: "demo-shop" }], {
      "platform-monorepo": [
        {
          kind: "seed",
          path: "/dev/platform-monorepo",
          configs: [
            {
              path: "/dev/platform-monorepo/test/fixtures/wrangler.toml",
              name: "demo-shop",
              envNames: {},
            },
          ],
        },
      ],
      "demo-shop": [
        {
          kind: "seed",
          path: "/dev/demo-shop",
          configs: [
            { path: "/dev/demo-shop/apps/nextjs/wrangler.jsonc", name: "demo-shop", envNames: {} },
          ],
        },
      ],
    })
    expect(entries.find((e) => e.worker === "demo-shop")?.repo).toBe("demo-shop")
  })
  it("prefers a repo named like the worker when nothing maps it", () => {
    const entries = buildRegistry([], {
      other: [
        {
          kind: "seed",
          path: "/dev/other",
          configs: [{ path: "/dev/other/wrangler.toml", name: "thing", envNames: {} }],
        },
      ],
      thing: [
        {
          kind: "seed",
          path: "/dev/thing",
          configs: [{ path: "/dev/thing/wrangler.toml", name: "thing", envNames: {} }],
        },
      ],
    })
    expect(entries.find((e) => e.worker === "thing")?.repo).toBe("thing")
  })
})

describe("layerRegistry", () => {
  const platform = Layer.mergeAll(NodeFileSystem.layer, NodePath.layer)
  const setup = () => {
    const home = mkdtempSync(join(tmpdir(), "kvwn-home-"))
    const dev = join(home, "dev")
    const work = join(home, "work")
    mkdirSync(join(dev, "demo-shop/apps/nextjs"), { recursive: true })
    writeFileSync(join(dev, "demo-shop/apps/nextjs/wrangler.jsonc"), `{"name":"demo-shop"}`)
    mkdirSync(join(work, "demo-shop/feat-x/apps/nextjs"), { recursive: true })
    writeFileSync(join(work, "demo-shop/feat-x/apps/nextjs/wrangler.jsonc"), `{"name":"demo-shop"}`)
    return { home, dev, work }
  }
  const layerFor = (home: string, dev: string, work: string) =>
    layerRegistry({
      devRoot: dev,
      workRoot: work,
      apps: Effect.succeed([{ slug: "demo-shop", repo: "demo-shop" }]),
    }).pipe(Layer.provideMerge(layerKvwnConfigStore(home)), Layer.provideMerge(platform))

  it("sync writes ~/.kvwn/registry.json and entries reads it back", async () => {
    const { home, dev, work } = setup()
    const layer = layerFor(home, dev, work)
    const synced = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* (yield* Registry).sync
      }).pipe(Effect.provide(layer)),
    )
    expect(synced.map((e) => e.worker)).toEqual(["demo-shop"])
    const file = JSON.parse(readFileSync(join(home, ".kvwn/registry.json"), "utf8"))
    expect(file.entries[0].worker).toBe("demo-shop")
    const entries = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* (yield* Registry).entries
      }).pipe(Effect.provide(layer)),
    )
    expect(entries).toEqual(synced)
  })

  it("lookup prefers a pinned link, then the newest worktree, then the seed", async () => {
    const { home, dev, work } = setup()
    const layer = layerFor(home, dev, work)
    const before = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* (yield* Registry).lookup("demo-shop-beta")
      }).pipe(Effect.provide(layer)),
    )
    expect(before?.localPaths).toEqual([join(work, "demo-shop/feat-x"), join(dev, "demo-shop")])
    mkdirSync(join(home, ".kvwn"), { recursive: true })
    writeFileSync(
      join(home, ".kvwn/config.json"),
      JSON.stringify({ links: { "demo-shop": "/pinned/path" } }),
    )
    const after = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* (yield* Registry).lookup("demo-shop-beta")
      }).pipe(Effect.provide(layer)),
    )
    expect(after?.localPaths[0]).toBe("/pinned/path")
  })
})

describe("an injected worker mapping as the registry's primary source", () => {
  const platform = Layer.mergeAll(NodeFileSystem.layer, NodePath.layer)

  it("prefers the server mapping for worker → repo and records app and stage", async () => {
    const home = mkdtempSync(join(tmpdir(), "kvwn-home-"))
    const dev = join(home, "dev")
    mkdirSync(join(dev, "demo-shop/apps/nextjs"), { recursive: true })
    writeFileSync(join(dev, "demo-shop/apps/nextjs/wrangler.jsonc"), `{"name":"demo-shop"}`)
    const layer = layerRegistry({
      devRoot: dev,
      workRoot: join(home, "work"),
      apps: Effect.succeed([]),
      workers: Effect.succeed([
        {
          name: "demo-shop-beta",
          app: "demo-shop",
          stage: "beta",
          repo: { owner: "g", name: "demo-shop", cloneUrl: "x" },
        },
        { name: "orphan", createdOn: "", modifiedOn: "" },
      ]),
    }).pipe(Layer.provideMerge(layerKvwnConfigStore(home)), Layer.provideMerge(platform))

    const entries = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* (yield* Registry).sync
      }).pipe(Effect.provide(layer)),
    )
    const beta = entries.find((e) => e.worker === "demo-shop-beta")
    expect(beta).toMatchObject({ app: "demo-shop", stage: "beta", repo: "demo-shop" })
    expect(beta?.localPaths).toContain(join(dev, "demo-shop"))
    // A script the mapping does not name is still registered, just without a repo.
    expect(entries.find((e) => e.worker === "orphan")).toMatchObject({ repo: "" })
  })

  it("falls back to the local scan when the server mapping is unavailable", async () => {
    const home = mkdtempSync(join(tmpdir(), "kvwn-home-"))
    const dev = join(home, "dev")
    mkdirSync(join(dev, "demo-shop/apps/nextjs"), { recursive: true })
    writeFileSync(join(dev, "demo-shop/apps/nextjs/wrangler.jsonc"), `{"name":"demo-shop"}`)
    const layer = layerRegistry({
      devRoot: dev,
      workRoot: join(home, "work"),
      apps: Effect.succeed([]),
      workers: Effect.succeed([]),
    }).pipe(Layer.provideMerge(layerKvwnConfigStore(home)), Layer.provideMerge(platform))
    const entries = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* (yield* Registry).sync
      }).pipe(Effect.provide(layer)),
    )
    expect(entries.map((e) => e.worker)).toContain("demo-shop")
  })
})
