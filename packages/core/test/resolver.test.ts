import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { NodeFileSystem, NodePath } from "@effect/platform-node"
import { Effect, Layer } from "effect"
import { transformSync } from "esbuild"
import { describe, expect, it } from "vitest"
import { Registry, type RegistryShape } from "../src/registry/index.ts"
import { layerSourceResolver, SourceResolver } from "../src/source/resolver.ts"
import { fixtureLayer } from "./helpers.ts"

const platform = Layer.mergeAll(NodeFileSystem.layer, NodePath.layer)

const build = (dir: string) => {
  const src = `export function boom(x: number) {\n  const y = x * 2\n  throw new Error("boom " + y)\n}\n`
  mkdirSync(join(dir, "src/lib"), { recursive: true })
  mkdirSync(join(dir, "dist"), { recursive: true })
  writeFileSync(join(dir, "src/lib/boom.ts"), src)
  const out = transformSync(src, {
    loader: "ts",
    sourcemap: true,
    sourcefile: "src/lib/boom.ts",
    minify: true,
  })
  writeFileSync(join(dir, "dist/worker.js"), out.code)
  writeFileSync(join(dir, "dist/worker.js.map"), out.map)
  const idx = out.code.indexOf('new Error("boom "')
  const before = out.code.slice(0, idx)
  return {
    line: before.split("\n").length,
    column: idx - before.lastIndexOf("\n"),
    map: out.map,
    code: out.code,
  }
}

const registryStub = (localPath: string | undefined): Layer.Layer<Registry> =>
  Layer.succeed(Registry, {
    sync: Effect.succeed([]),
    entries: Effect.succeed([]),
    lookup: () => Effect.succeed(undefined),
    localPath: () => Effect.succeed(localPath),
  } satisfies RegistryShape)

const multipart = (map: string, code: string) =>
  [
    "--BOUNDARY",
    'Content-Disposition: form-data; name="worker.js"; filename="worker.js"',
    "Content-Type: application/javascript+module",
    "",
    code,
    "--BOUNDARY",
    'Content-Disposition: form-data; name="worker.js.map"; filename="worker.js.map"',
    "Content-Type: application/source-map",
    "",
    map,
    "--BOUNDARY--",
    "",
  ].join("\r\n")

describe("SourceResolver", () => {
  it("resolves frames through the deployed sourcemap and attaches local snippets", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kvwn-res-"))
    const b = build(dir)
    const layer = layerSourceResolver.pipe(
      Layer.provide(registryStub(dir)),
      Layer.provide(
        fixtureLayer({
          "GET /workers/scripts/w/content/v2": {
            raw: multipart(b.map, b.code),
            contentType: "multipart/form-data; boundary=BOUNDARY",
          },
        }),
      ),
      Layer.provide(platform),
    )
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const r = yield* SourceResolver
        return yield* r.resolve("w", [
          {
            raw: `at boom (worker.js:${b.line}:${b.column})`,
            file: "worker.js",
            line: b.line,
            column: b.column,
            resolved: false,
          },
        ])
      }).pipe(Effect.provide(layer)),
    )
    expect(result.source).toBe("deployed")
    expect(result.frames[0]).toMatchObject({ file: "src/lib/boom.ts", line: 3, resolved: true })
    expect(result.frames[0]?.snippet?.render()).toContain("> 3 | ")
    expect(result.localPath).toBe(dir)
  })

  it("falls back to local build maps when the deployed content has none", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kvwn-res-"))
    const b = build(dir)
    const layer = layerSourceResolver.pipe(
      Layer.provide(registryStub(dir)),
      Layer.provide(
        fixtureLayer({
          "GET /workers/scripts/w/content/v2": {
            raw: multipart("", b.code).replace(
              /--BOUNDARY\r\nContent-Disposition: form-data; name="worker.js.map"[\s\S]*?\r\n\r\n\r\n/,
              "",
            ),
            contentType: "multipart/form-data; boundary=BOUNDARY",
          },
        }),
      ),
      Layer.provide(platform),
    )
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* (yield* SourceResolver).resolve("w", [
          { raw: "x", file: "worker.js", line: b.line, column: b.column, resolved: false },
        ])
      }).pipe(Effect.provide(layer)),
    )
    expect(result.source).toBe("local")
    expect(result.frames[0]).toMatchObject({ file: "src/lib/boom.ts", line: 3, resolved: true })
  })

  it("leaves frames raw and reports 'none' when nothing resolves", async () => {
    const layer = layerSourceResolver.pipe(
      Layer.provide(registryStub(undefined)),
      Layer.provide(
        fixtureLayer({
          "GET /workers/scripts/w/content/v2": {
            status: 404,
            body: { success: false, errors: [{ code: 10007, message: "not found" }] },
          },
        }),
      ),
      Layer.provide(platform),
    )
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* (yield* SourceResolver).resolve("w", [
          { raw: "x", file: "worker.js", line: 1, column: 1, resolved: false },
        ])
      }).pipe(Effect.provide(layer)),
    )
    expect(result.source).toBe("none")
    expect(result.frames[0]?.resolved).toBe(false)
  })
})
