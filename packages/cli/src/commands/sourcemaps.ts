import { readdir, readFile, stat } from "node:fs/promises"
import { basename, join, relative, sep } from "node:path"
import { Station, StationError, type StationApi } from "@kvwn/core"
import { Console, Effect, Option } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { renderTable, toJson } from "../output.ts"
import { root } from "../root.ts"
import { withStation } from "../runtime.ts"

const limit = 12 * 1024 * 1024
const fileError = (message: string) =>
  new StationError({ status: 400, endpoint: "sourcemaps upload", message })

async function mapFiles(path: string) {
  const metadata = await stat(path)
  if (!metadata.isDirectory()) return [{ file: path, name: basename(path) }]
  return (await readdir(path, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile() && entry.name.endsWith(".map"))
    .map((entry) => {
      const file = join(entry.parentPath, entry.name)
      return { file, name: relative(path, file).split(sep).join("/") }
    })
    .sort((a, b) => a.name.localeCompare(b.name))
}

const print = (maps: ReadonlyArray<StationApi.SourceMapFile>) =>
  maps.length
    ? renderTable(
        ["ENVIRONMENT", "RELEASE", "BUNDLE", "DEBUG ID", "BYTES"],
        maps.map((map) => [map.environment, map.release, map.path, map.debugId ?? "—", map.bytes]),
      )
    : "No source maps uploaded"

const upload = Command.make(
  "upload",
  {
    project: Argument.String("project"),
    input: Argument.String("input").pipe(Argument.withDescription("A source map or build folder")),
    environment: Flag.String("environment").pipe(Flag.withDefault("production")),
    release: Flag.String("release"),
    servedPath: Flag.String("path").pipe(
      Flag.withDescription("Served bundle path for a single map"),
      Flag.optional,
    ),
  },
  ({ project, input, release, environment, servedPath }) =>
    Effect.gen(function* () {
      const { json } = yield* root
      const files = yield* Effect.tryPromise({
        try: () => mapFiles(input),
        catch: () => fileError(`could not read ${input}`),
      })
      if (!files.length) return yield* fileError(`no source maps in ${input}`)
      const path = Option.getOrUndefined(servedPath)
      if (path && files.length !== 1) return yield* fileError("--path requires one source map")
      yield* withStation(
        Effect.gen(function* () {
          const station = yield* Station
          const uploaded: StationApi.SourceMapFile[] = []
          for (const file of files) {
            const size = yield* Effect.tryPromise({
              try: async () => (await stat(file.file)).size,
              catch: () => fileError(`could not read ${file.file}`),
            })
            if (size > limit) return yield* fileError(`${file.file} exceeds the 12 MiB limit`)
            const data = yield* Effect.tryPromise({
              try: () => readFile(file.file),
              catch: () => fileError(`could not read ${file.file}`),
            })
            uploaded.push(yield* station.uploadSourceMap(
              project,
              { environment, release, path: path ?? file.name.replace(/\.map$/, "") },
              data,
            ))
          }
          yield* Console.log(json ? toJson(uploaded) : print(uploaded))
        }),
      )
    }),
).pipe(Command.withDescription("Upload JS build source maps with a station upload token"))

export const sourcemaps = Command.make(
  "sourcemaps",
  {
    project: Argument.String("project"),
    environment: Flag.String("environment").pipe(Flag.optional),
    release: Flag.String("release").pipe(Flag.optional),
  },
  ({ project, environment, release }) =>
    Effect.gen(function* () {
      const { json } = yield* root
      yield* withStation(
        Effect.gen(function* () {
          const maps = yield* (yield* Station).sourceMaps(
            project, Option.getOrUndefined(environment), Option.getOrUndefined(release),
          )
          yield* Console.log(json ? toJson(maps) : print(maps))
        }),
      )
    }),
).pipe(Command.withDescription("List uploaded JavaScript maps"), Command.withSubcommands([upload]))
