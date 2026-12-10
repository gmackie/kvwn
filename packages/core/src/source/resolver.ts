import { Context, Effect, FileSystem, Layer, Path } from "effect"
import { HttpClientRequest } from "effect/http"
import { CloudflareApi } from "../cloudflare/api.ts"
import { Registry } from "../registry/index.ts"
import { findLocalSourceMaps } from "./local.ts"
import { parseMultipart, sourceMapParts } from "./multipart.ts"
import { type RepoInfo, repoInfo } from "./repo.ts"
import { extractSnippet, type Snippet } from "./snippets.ts"
import { SourceMapIndex } from "./sourcemap.ts"

/** Minimal frame shape (structurally compatible with model/invocation StackFrame). */
export interface FrameInput {
  readonly raw: string
  readonly file?: string | undefined
  readonly line?: number | undefined
  readonly column?: number | undefined
  readonly fn?: string | undefined
  readonly resolved: boolean
}

export interface ResolvedFrame extends FrameInput {
  /** Absolute path of the original file when it exists locally. */
  readonly localFile?: string | undefined
  readonly snippet?: Snippet | undefined
}

export interface ResolveResult {
  readonly frames: ReadonlyArray<ResolvedFrame>
  /** Where the sourcemap came from. */
  readonly source: "deployed" | "local" | "none"
  readonly localPath: string | undefined
  readonly repo: RepoInfo | undefined
}

export interface SourceResolverShape {
  /** Load sourcemaps for a worker: the deployed bundle's maps, else the newest local build maps. */
  readonly index: (worker: string) => Effect.Effect<{
    index: SourceMapIndex
    source: ResolveResult["source"]
    localPath: string | undefined
  }>
  readonly resolve: (
    worker: string,
    frames: ReadonlyArray<FrameInput>,
  ) => Effect.Effect<ResolveResult>
}

export class SourceResolver extends Context.Service<SourceResolver, SourceResolverShape>()(
  "kvwn/SourceResolver",
) {}

const isTextFile = (p: string) => /\.(ts|tsx|js|jsx|mjs|cjs|mts|cts)$/.test(p)

export const layerSourceResolver = Layer.effect(
  SourceResolver,
  Effect.gen(function* () {
    const api = yield* CloudflareApi
    const registry = yield* Registry
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const platform = yield* Effect.context<FileSystem.FileSystem | Path.Path>()

    const deployedMaps = (worker: string) =>
      Effect.gen(function* () {
        // Account-relative so an embedded CloudflareApi can route it however it likes.
        const path = `/workers/scripts/${encodeURIComponent(worker)}/content/v2`
        const response = yield* api.raw(HttpClientRequest.get(path))
        const text = yield* response.text.pipe(Effect.orElseSucceed(() => ""))
        const boundary = /boundary=([^;\s]+)/.exec(response.headers["content-type"] ?? "")?.[1]
        const parts = parseMultipart(text, boundary)
        return sourceMapParts(parts).map((p) => ({
          generatedFile: p.filename ?? p.name,
          map: p.body,
        }))
      }).pipe(Effect.orElseSucceed(() => []))

    const localMaps = (localPath: string) =>
      Effect.gen(function* () {
        const files = yield* findLocalSourceMaps(localPath)
        // newest first; take at most 50 maps to bound work
        const maps: Array<{ generatedFile: string; map: string }> = []
        for (const file of files.slice(0, 50)) {
          const map = yield* fs.readFileString(file).pipe(Effect.orElseSucceed(() => ""))
          if (map) maps.push({ generatedFile: path.basename(file), map })
        }
        return maps
      }).pipe(Effect.orElseSucceed(() => []))

    const index = (worker: string) =>
      Effect.gen(function* () {
        const localPath = yield* registry.localPath(worker)
        const deployed = SourceMapIndex.fromMaps(yield* deployedMaps(worker))
        if (deployed.size > 0) return { index: deployed, source: "deployed" as const, localPath }
        if (localPath) {
          const local = SourceMapIndex.fromMaps(yield* localMaps(localPath))
          if (local.size > 0) return { index: local, source: "local" as const, localPath }
        }
        return { index: SourceMapIndex.fromMaps([]), source: "none" as const, localPath }
      })

    const findLocalFile = (localPath: string, rel: string) =>
      Effect.gen(function* () {
        // sourcemap sources are relative to the bundle; try common roots
        const cleaned = rel.replace(/^(\.\.\/)+/, "").replace(/^\.\//, "")
        const candidates = [
          path.join(localPath, cleaned),
          path.join(localPath, "apps/web", cleaned),
          path.join(localPath, "apps/nextjs", cleaned),
          path.join(localPath, "src", cleaned),
        ]
        for (const c of candidates) {
          if (yield* fs.exists(c).pipe(Effect.orElseSucceed(() => false))) return c
        }
        // last resort: match by suffix anywhere under the checkout (bounded glob)
        const matches = yield* fs
          .glob(`**/${cleaned}`, { root: localPath, exclude: ["**/node_modules/**"] })
          .pipe(Effect.orElseSucceed(() => [] as Array<string>))
        const first = matches[0]
        return first ? (path.isAbsolute(first) ? first : path.join(localPath, first)) : undefined
      })

    const resolve = (worker: string, frames: ReadonlyArray<FrameInput>) =>
      Effect.gen(function* () {
        const { index: idx, source, localPath } = yield* index(worker)
        const repo = localPath ? yield* repoInfo(localPath) : undefined
        const out: Array<ResolvedFrame> = []
        for (const frame of frames) {
          if (idx.size === 0 || frame.file === undefined || frame.line === undefined) {
            out.push(frame)
            continue
          }
          const original = idx.resolve({
            file: frame.file,
            line: frame.line,
            column: frame.column ?? 1,
          })
          if (!original) {
            out.push(frame)
            continue
          }
          let localFile: string | undefined
          let snippet: Snippet | undefined
          if (localPath && isTextFile(original.file)) {
            localFile = yield* findLocalFile(localPath, original.file)
            if (localFile) {
              const text = yield* fs.readFileString(localFile).pipe(Effect.orElseSucceed(() => ""))
              if (text) snippet = extractSnippet(text, original.line)
            }
          }
          out.push({
            ...frame,
            file: original.file,
            line: original.line,
            column: original.column,
            fn: original.fn ?? frame.fn,
            resolved: true,
            localFile,
            snippet,
          })
        }
        return { frames: out, source, localPath, repo }
      })

    return {
      index: (worker) => Effect.provide(index(worker), platform),
      resolve: (worker, frames) => Effect.provide(resolve(worker, frames), platform),
    }
  }),
)
