import { Context, Effect, FileSystem, Layer, Path, Schema } from "effect"

export const KvwnConfigSchema = Schema.Struct({
  accountId: Schema.optional(Schema.String),
  /** worker name → pinned local checkout path */
  links: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  /** The station, kvwn's deployed error tracker. Its token is kept in a file of its own. */
  station: Schema.optional(Schema.Struct({ url: Schema.String })),
})
export type KvwnConfig = typeof KvwnConfigSchema.Type

export interface KvwnPaths {
  readonly root: string // ~/.kvwn
  readonly config: string // ~/.kvwn/config.json
  readonly registry: string // ~/.kvwn/registry.json
  readonly bundles: string // ~/.kvwn/bundles
}

export const kvwnPaths = (home: string): KvwnPaths => ({
  root: `${home}/.kvwn`,
  config: `${home}/.kvwn/config.json`,
  registry: `${home}/.kvwn/registry.json`,
  bundles: `${home}/.kvwn/bundles`,
})

export class KvwnConfigStore extends Context.Service<
  KvwnConfigStore,
  {
    readonly paths: KvwnPaths
    readonly load: Effect.Effect<KvwnConfig>
    readonly update: (f: (c: KvwnConfig) => KvwnConfig) => Effect.Effect<KvwnConfig>
  }
>()("kvwn/ConfigStore") {}

export const layerKvwnConfigStore = (home: string = process.env.HOME ?? "") =>
  Layer.effect(
    KvwnConfigStore,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const paths = kvwnPaths(home)
      const load: Effect.Effect<KvwnConfig> = Effect.gen(function* () {
        const exists = yield* fs.exists(paths.config).pipe(Effect.orElseSucceed(() => false))
        if (!exists) return {}
        const text = yield* fs.readFileString(paths.config).pipe(Effect.orElseSucceed(() => "{}"))
        try {
          return Schema.decodeUnknownSync(KvwnConfigSchema)(JSON.parse(text))
        } catch {
          return {}
        }
      })
      const update = (f: (c: KvwnConfig) => KvwnConfig) =>
        Effect.gen(function* () {
          const next = f(yield* load)
          yield* fs
            .makeDirectory(path.dirname(paths.config), { recursive: true })
            .pipe(Effect.ignore)
          yield* fs
            .writeFileString(paths.config, `${JSON.stringify(next, null, 2)}\n`)
            .pipe(Effect.ignore)
          return next
        })
      return { paths, load, update }
    }),
  )
