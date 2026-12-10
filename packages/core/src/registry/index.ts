import { Context, Effect, FileSystem, Layer, Path, Schema } from "effect"
import { KvwnConfigStore } from "../config.ts"
import { parseWranglerConfigNames, WRANGLER_CONFIG_FILES, type WranglerNames } from "./wrangler.ts"

export interface DiscoveredConfig extends WranglerNames {
  readonly path: string
}

export interface Checkout {
  readonly kind: "seed" | "worktree"
  readonly path: string
  readonly configs: ReadonlyArray<DiscoveredConfig>
}

export const RegistryEntrySchema = Schema.Struct({
  worker: Schema.String,
  repo: Schema.String,
  configPath: Schema.String,
  /** Preferred first: pinned link, then newest worktree, then the seed. */
  localPaths: Schema.Array(Schema.String),
  env: Schema.optional(Schema.String),
  /** App and stage, when a mapping source knows this worker. */
  app: Schema.optional(Schema.String),
  stage: Schema.optional(Schema.String),
})
export type RegistryEntry = typeof RegistryEntrySchema.Type

const IGNORED_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  ".wrangler",
  ".next",
  "build",
  ".turbo",
  "target",
])
const MAX_DEPTH = 4

/** Walk a checkout looking for wrangler config files (bounded depth, skips build dirs). */
const scanConfigs = (root: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const found: Array<DiscoveredConfig> = []
    const walk = (dir: string, depth: number): Effect.Effect<void> =>
      Effect.gen(function* () {
        const entries = yield* fs
          .readDirectory(dir)
          .pipe(Effect.orElseSucceed(() => [] as Array<string>))
        for (const entry of entries) {
          const full = path.join(dir, entry)
          if ((WRANGLER_CONFIG_FILES as ReadonlyArray<string>).includes(entry)) {
            const text = yield* fs.readFileString(full).pipe(Effect.orElseSucceed(() => ""))
            const names = parseWranglerConfigNames(full, text)
            if (names) found.push({ path: full, ...names })
            continue
          }
          if (depth >= MAX_DEPTH || IGNORED_DIRS.has(entry) || entry.startsWith(".")) continue
          const stat = yield* fs.stat(full).pipe(Effect.option)
          if (stat._tag === "Some" && stat.value.type === "Directory") yield* walk(full, depth + 1)
        }
      })
    yield* walk(root, 0)
    return found
  })

export interface CheckoutRoots {
  readonly repo: string
  readonly devRoot: string
  readonly workRoot: string
}

/** Locate `<devRoot>/<repo>` (seed) and `<workRoot>/<repo>/*` (worktrees), newest worktree first. */
export const findLocalCheckouts = ({ repo, devRoot, workRoot }: CheckoutRoots) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const out: Array<Checkout & { mtime: number }> = []
    const workDir = path.join(workRoot, repo)
    const worktrees = yield* fs
      .readDirectory(workDir)
      .pipe(Effect.orElseSucceed(() => [] as Array<string>))
    for (const wt of worktrees) {
      const full = path.join(workDir, wt)
      const stat = yield* fs.stat(full).pipe(Effect.option)
      if (stat._tag !== "Some" || stat.value.type !== "Directory") continue
      const configs = yield* scanConfigs(full)
      const mtime = stat.value.mtime._tag === "Some" ? stat.value.mtime.value.getTime() : 0
      out.push({ kind: "worktree", path: full, configs, mtime })
    }
    out.sort((a, b) => b.mtime - a.mtime)
    const seed = path.join(devRoot, repo)
    if (yield* fs.exists(seed).pipe(Effect.orElseSucceed(() => false))) {
      out.push({ kind: "seed", path: seed, configs: yield* scanConfigs(seed), mtime: 0 })
    }
    return out.map(({ mtime: _m, ...c }) => c)
  })

/** Suffixes commonly appended to a worker name per stage or preview environment. */
const STAGE_SUFFIX = /-(beta|onebox|router|staging|production(-cf)?|preview|pr-\d+)$/

export const baseWorkerName = (name: string): string => name.replace(STAGE_SUFFIX, "")

/** Exact match first, then match on stage-stripped base names. */
export const matchWorker = (
  worker: string,
  entries: ReadonlyArray<RegistryEntry>,
): RegistryEntry | undefined => {
  const exact = entries.find((e) => e.worker === worker)
  if (exact) return exact
  const base = baseWorkerName(worker)
  return (
    entries.find((e) => e.worker === base) ??
    entries.find((e) => baseWorkerName(e.worker) === base && e.env === undefined) ??
    entries.find((e) => baseWorkerName(e.worker) === base)
  )
}

/**
 * An app slug and the repository it lives in. kvwn discovers these from directory names under
 * `devRoot`; an embedder can supply authoritative ones (see `RegistryOptions.apps`).
 */
export interface AppRepo {
  readonly slug: string
  readonly repo: string
}

/** Join known app→repo pairs with discovered checkouts into one entry per worker name. */
export const buildRegistry = (
  apps: ReadonlyArray<AppRepo>,
  checkouts: Record<string, ReadonlyArray<Checkout>>,
): ReadonlyArray<RegistryEntry> => {
  const byWorker = new Map<string, { entry: RegistryEntry; score: number }>()
  const repoBySlug = new Map(apps.map((a) => [a.slug, a.repo] as const))
  const repos = new Set<string>([...apps.map((a) => a.repo), ...Object.keys(checkouts)])
  /** How confident we are that `repo` is where `worker` lives. */
  const score = (worker: string, repo: string): number => {
    const base = baseWorkerName(worker)
    if (repoBySlug.get(base) === repo || repoBySlug.get(worker) === repo) return 3
    if (repo.toLowerCase() === base.toLowerCase()) return 2
    if (
      [...repoBySlug.entries()].some(
        ([slug, r]) => r === repo && (worker.startsWith(slug) || base.startsWith(slug)),
      )
    )
      return 1
    return 0
  }
  for (const repo of repos) {
    const list = checkouts[repo] ?? []
    // localPaths: seed first, then worktrees (newest first); lookup() reorders for preference
    const worktrees = list.filter((c) => c.kind === "worktree").map((c) => c.path)
    const seed = list.find((c) => c.kind === "seed")
    const localPaths = [...(seed ? [seed.path] : []), ...worktrees]
    // configs from the seed win for naming; fall back to any checkout
    const configSource = seed ?? list[0]
    for (const cfg of configSource?.configs ?? []) {
      const add = (worker: string, env: string | undefined) => {
        const s = score(worker, repo)
        const existing = byWorker.get(worker)
        if (existing && existing.score >= s) return
        byWorker.set(worker, {
          score: s,
          entry: { worker, repo, configPath: cfg.path, localPaths, ...(env ? { env } : {}) },
        })
      }
      add(cfg.name, undefined)
      for (const [env, name] of Object.entries(cfg.envNames)) add(name, env)
    }
  }
  return [...byWorker.values()].map((v) => v.entry).sort((a, b) => a.worker.localeCompare(b.worker))
}

// ── Service ─────────────────────────────────────────────────────────

export interface RegistryShape {
  /** Rebuild from forge + filesystem and persist to ~/.kvwn/registry.json. */
  readonly sync: Effect.Effect<ReadonlyArray<RegistryEntry>>
  /** Load the persisted registry (syncing if absent). */
  readonly entries: Effect.Effect<ReadonlyArray<RegistryEntry>>
  /** Resolve a worker to its entry, honouring `kvwn link` pins first. */
  readonly lookup: (worker: string) => Effect.Effect<RegistryEntry | undefined>
  /** Preferred local path for a worker: pinned link → newest worktree → seed. */
  readonly localPath: (worker: string) => Effect.Effect<string | undefined>
}

export class Registry extends Context.Service<Registry, RegistryShape>()("kvwn/Registry") {}

export interface RegistryOptions {
  readonly devRoot: string
  readonly workRoot: string
  /** Authoritative app→repo pairs, when something knows better than the directory scan. */
  readonly apps?: Effect.Effect<ReadonlyArray<AppRepo>>
  /**
   * An authoritative worker → app/stage/repo mapping. kvwn has none of its own — it only scans
   * wrangler configs — so this is the seam an embedder fills to beat that guesswork.
   */
  readonly workers?: Effect.Effect<ReadonlyArray<WorkerMapping>>
}

/** What a mapping source must tell the registry about a worker. */
export interface WorkerMapping {
  readonly name: string
  readonly app?: string | undefined
  readonly stage?: string | undefined
  readonly repo?: { readonly name: string } | undefined
}

export const defaultRegistryOptions = (home: string = process.env.HOME ?? ""): RegistryOptions => ({
  devRoot: `${home}/dev`,
  workRoot: `${home}/work`,
})

const RegistryFile = Schema.Struct({
  syncedAt: Schema.String,
  entries: Schema.Array(RegistryEntrySchema),
})

export const layerRegistry = (options: RegistryOptions = defaultRegistryOptions()) =>
  Layer.effect(
    Registry,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const store = yield* KvwnConfigStore
      const apps = options.apps ?? Effect.succeed([] as ReadonlyArray<AppRepo>)
      const platform = yield* Effect.context<FileSystem.FileSystem | Path.Path>()

      /** Entries a mapping source told us about, joined with whatever checkouts exist locally. */
      const fromMapping = Effect.gen(function* () {
        const workers = options.workers ? yield* options.workers : []
        if (workers.length === 0) return []
        const byRepo = new Map<string, ReadonlyArray<string>>()
        const out: Array<RegistryEntry> = []
        for (const w of workers) {
          const repo = w.repo?.name ?? ""
          if (repo && !byRepo.has(repo)) {
            const found = yield* findLocalCheckouts({
              repo,
              devRoot: options.devRoot,
              workRoot: options.workRoot,
            })
            const seed = found.find((c) => c.kind === "seed")
            const worktrees = found.filter((c) => c.kind === "worktree").map((c) => c.path)
            byRepo.set(repo, [...(seed ? [seed.path] : []), ...worktrees])
          }
          out.push({
            worker: w.name,
            repo,
            configPath: "",
            localPaths: byRepo.get(repo) ?? [],
            ...(w.app ? { app: w.app } : {}),
            ...(w.stage ? { stage: w.stage } : {}),
          })
        }
        return out
      })

      const sync = Effect.gen(function* () {
        const platformEntries = yield* fromMapping
        const known = yield* apps
        // every repo checked out locally is a candidate, plus any the caller named
        const devRepos = yield* fs
          .readDirectory(options.devRoot)
          .pipe(Effect.orElseSucceed(() => [] as Array<string>))
        const repos = new Set<string>(known.map((a) => a.repo))
        for (const r of devRepos) if (!r.startsWith(".")) repos.add(r)
        const checkouts: Record<string, ReadonlyArray<Checkout>> = {}
        for (const repo of repos) {
          const found = yield* findLocalCheckouts({
            repo,
            devRoot: options.devRoot,
            workRoot: options.workRoot,
          })
          if (found.some((c) => c.configs.length > 0)) checkouts[repo] = found
        }
        const local = buildRegistry(known, checkouts)
        // The injected mapping wins; local discovery fills in configPath and any worker it
        // does not know about.
        const merged = new Map<string, RegistryEntry>()
        for (const e of local) merged.set(e.worker, e)
        for (const e of platformEntries) {
          const found = merged.get(e.worker)
          merged.set(e.worker, {
            ...e,
            repo: e.repo || (found?.repo ?? ""),
            configPath: found?.configPath ?? "",
            localPaths: e.localPaths.length > 0 ? e.localPaths : (found?.localPaths ?? []),
            ...(found?.env ? { env: found.env } : {}),
          })
        }
        const entries = [...merged.values()].sort((a, b) => a.worker.localeCompare(b.worker))
        yield* fs
          .makeDirectory(path.dirname(store.paths.registry), { recursive: true })
          .pipe(Effect.ignore)
        yield* fs
          .writeFileString(
            store.paths.registry,
            `${JSON.stringify({ syncedAt: new Date().toISOString(), entries }, null, 2)}\n`,
          )
          .pipe(Effect.ignore)
        return entries
      })

      const entries = Effect.gen(function* () {
        const exists = yield* fs
          .exists(store.paths.registry)
          .pipe(Effect.orElseSucceed(() => false))
        if (!exists) return yield* sync
        const text = yield* fs
          .readFileString(store.paths.registry)
          .pipe(Effect.orElseSucceed(() => ""))
        let parsed: unknown
        try {
          parsed = JSON.parse(text || "{}")
        } catch {
          return yield* sync
        }
        const decoded = Schema.decodeUnknownResult(RegistryFile)(parsed)
        return decoded._tag === "Success" ? decoded.success.entries : yield* sync
      })

      const lookup = (worker: string) =>
        Effect.gen(function* () {
          const all = yield* entries
          const entry = matchWorker(worker, all)
          const cfg = yield* store.load
          const pinned = cfg.links?.[worker] ?? (entry ? cfg.links?.[entry.worker] : undefined)
          if (!entry && !pinned) return undefined
          if (!entry) return { worker, repo: "", configPath: "", localPaths: [pinned!] }
          const localPaths = pinned
            ? [pinned, ...entry.localPaths.filter((p) => p !== pinned)]
            : // newest worktree first, seed last
              [...entry.localPaths.slice(1), ...entry.localPaths.slice(0, 1)]
          return { ...entry, localPaths }
        })

      const localPath = (worker: string) => lookup(worker).pipe(Effect.map((e) => e?.localPaths[0]))

      return {
        sync: Effect.provide(sync, platform),
        entries: Effect.provide(entries, platform),
        lookup: (worker: string) => Effect.provide(lookup(worker), platform),
        localPath: (worker: string) => Effect.provide(localPath(worker), platform),
      }
    }),
  )
