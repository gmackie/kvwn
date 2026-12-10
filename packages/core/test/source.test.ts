import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { NodeFileSystem, NodePath } from "@effect/platform-node"
import { Effect, Layer } from "effect"
import { transformSync } from "esbuild"
import { describe, expect, it } from "vitest"
import { findLocalSourceMaps } from "../src/source/local.ts"
import { parseMultipart, sourceMapParts } from "../src/source/multipart.ts"
import { repoInfo } from "../src/source/repo.ts"
import { extractSnippet } from "../src/source/snippets.ts"
import { SourceMapIndex } from "../src/source/sourcemap.ts"

const fixture = readFileSync(join(import.meta.dirname, "fixtures/content-v2.multipart"), "utf8")

describe("parseMultipart", () => {
  it("splits a Cloudflare content/v2 body into named parts", () => {
    const parts = parseMultipart(fixture)
    expect(parts.length).toBeGreaterThan(0)
    const js = parts.find((p) => p.contentType.includes("javascript"))
    expect(js?.name).toMatch(/\.m?js$/)
    expect(js?.body.length).toBeGreaterThan(10)
  })
  it("selects only sourcemap parts", () => {
    const parts = [
      {
        name: "worker.js",
        filename: "worker.js",
        contentType: "application/javascript+module",
        body: "x",
      },
      {
        name: "worker.js.map",
        filename: "worker.js.map",
        contentType: "application/source-map",
        body: '{"version":3}',
      },
    ]
    expect(sourceMapParts(parts).map((p) => p.name)).toEqual(["worker.js.map"])
  })
})

/** Compile a tiny TS module with esbuild so we get a real sourcemap and a known generated position. */
const compiled = () => {
  const src = `export function boom(x: number) {\n  const y = x * 2\n  throw new Error("boom " + y)\n}\n`
  const out = transformSync(src, {
    loader: "ts",
    sourcemap: true,
    sourcefile: "src/lib/boom.ts",
    minify: true,
  })
  const idx = out.code.indexOf('new Error("boom "')
  const before = out.code.slice(0, idx)
  const line = before.split("\n").length
  const column = idx - before.lastIndexOf("\n") // 1-based
  return { code: out.code, map: out.map, line, column }
}

describe("SourceMapIndex", () => {
  it("resolves a generated position back to the original TS file and line", () => {
    const c = compiled()
    const index = SourceMapIndex.fromMaps([{ generatedFile: "worker.js", map: c.map }])
    const pos = index.resolve({ file: "worker.js", line: c.line, column: c.column })
    expect(pos).toMatchObject({ file: "src/lib/boom.ts", line: 3 })
  })
  it("falls back to any map when the generated file name does not match (single-bundle workers)", () => {
    const c = compiled()
    const index = SourceMapIndex.fromMaps([{ generatedFile: "index.js", map: c.map }])
    expect(index.resolve({ file: "worker.js", line: c.line, column: c.column })?.file).toBe(
      "src/lib/boom.ts",
    )
  })
  it("normalizes leading ../ segments in original file paths", () => {
    const c = compiled()
    const map = JSON.parse(c.map)
    map.sources = ["../../src/lib/boom.ts"]
    const index = SourceMapIndex.fromMaps([{ generatedFile: "worker.js", map }])
    expect(index.resolve({ file: "worker.js", line: c.line, column: c.column })?.file).toBe(
      "src/lib/boom.ts",
    )
  })
  it("returns undefined for unmapped positions", () => {
    const c = compiled()
    const index = SourceMapIndex.fromMaps([{ generatedFile: "worker.js", map: c.map }])
    expect(index.resolve({ file: "worker.js", line: 999, column: 1 })).toBeUndefined()
  })
})

describe("extractSnippet", () => {
  it("returns numbered lines around the target with the target flagged", () => {
    const text = Array.from({ length: 50 }, (_, i) => `line ${i + 1}`).join("\n")
    const s = extractSnippet(text, 20, 2)
    expect(s.startLine).toBe(18)
    expect(s.lines).toEqual(["line 18", "line 19", "line 20", "line 21", "line 22"])
    expect(s.render()).toContain("> 20 | line 20")
    expect(s.render()).toContain("  18 | line 18")
  })
  it("clamps at file boundaries", () => {
    const s = extractSnippet("a\nb\nc", 1, 5)
    expect(s.startLine).toBe(1)
    expect(s.lines).toEqual(["a", "b", "c"])
  })
})

describe("findLocalSourceMaps", () => {
  it("finds .map files under build output directories, newest first, ignoring node_modules", async () => {
    const root = mkdtempSync(join(tmpdir(), "kvwn-src-"))
    mkdirSync(join(root, "dist/assets"), { recursive: true })
    mkdirSync(join(root, "node_modules/x"), { recursive: true })
    mkdirSync(join(root, ".vinext/server"), { recursive: true })
    writeFileSync(join(root, "dist/worker.js.map"), "{}")
    writeFileSync(join(root, "dist/assets/chunk.js.map"), "{}")
    writeFileSync(join(root, "node_modules/x/ignored.js.map"), "{}")
    writeFileSync(join(root, ".vinext/server/index.js.map"), "{}")
    utimesSync(join(root, "dist/worker.js.map"), new Date(2000, 0, 1), new Date(2000, 0, 1))
    const layer = Layer.mergeAll(NodeFileSystem.layer, NodePath.layer)
    const maps = await Effect.runPromise(findLocalSourceMaps(root).pipe(Effect.provide(layer)))
    const rel = maps.map((m) => m.replace(`${root}/`, ""))
    expect(rel).toHaveLength(3)
    expect(rel).not.toContain("node_modules/x/ignored.js.map")
    expect(rel[rel.length - 1]).toBe("dist/worker.js.map")
  })
})

describe("repoInfo", () => {
  it("reports branch, sha and dirty flag for a git checkout", async () => {
    const root = mkdtempSync(join(tmpdir(), "kvwn-git-"))
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: root })
    writeFileSync(join(root, "a.txt"), "1")
    execFileSync("git", ["add", "."], { cwd: root })
    execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init"], {
      cwd: root,
    })
    writeFileSync(join(root, "b.txt"), "2")
    const info = await Effect.runPromise(repoInfo(root))
    expect(info?.branch).toBe("main")
    expect(info?.head).toMatch(/^[0-9a-f]{40}$/)
    expect(info?.dirty).toBe(true)
  })
  it("returns undefined outside a git repo", async () => {
    const root = mkdtempSync(join(tmpdir(), "kvwn-nogit-"))
    expect(await Effect.runPromise(repoInfo(root))).toBeUndefined()
  })
})
