import { Effect, FileSystem, Path } from "effect"

/** Build output directories where worker bundles and their maps end up. */
export const BUILD_DIRS = [
  "dist",
  ".vinext",
  ".open-next",
  ".wrangler",
  "build",
  ".output",
  "out",
] as const
const SKIP = new Set(["node_modules", ".git", ".turbo", ".next", "target"])
const MAX_DEPTH = 6

/** Find `*.map` files under a checkout's build dirs, newest first. */
export const findLocalSourceMaps = (root: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const found: Array<{ path: string; mtime: number }> = []
    const walk = (dir: string, depth: number, inBuild: boolean): Effect.Effect<void> =>
      Effect.gen(function* () {
        const entries = yield* fs
          .readDirectory(dir)
          .pipe(Effect.orElseSucceed(() => [] as Array<string>))
        for (const entry of entries) {
          if (SKIP.has(entry)) continue
          const full = path.join(dir, entry)
          const stat = yield* fs.stat(full).pipe(Effect.option)
          if (stat._tag !== "Some") continue
          if (stat.value.type === "Directory") {
            if (depth >= MAX_DEPTH) continue
            const isBuild = inBuild || (BUILD_DIRS as ReadonlyArray<string>).includes(entry)
            // outside build dirs only descend into non-hidden dirs to find nested packages
            if (!isBuild && entry.startsWith(".")) continue
            yield* walk(full, depth + 1, isBuild)
          } else if (inBuild && entry.endsWith(".map")) {
            const mtime = stat.value.mtime._tag === "Some" ? stat.value.mtime.value.getTime() : 0
            found.push({ path: full, mtime })
          }
        }
      })
    yield* walk(root, 0, false)
    return found.sort((a, b) => b.mtime - a.mtime).map((f) => f.path)
  })
