import { Station, type StationApi } from "@kvwn/core"
import { Console, Effect, Option } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { UsageError } from "../errors.ts"
import { renderTable, toJson } from "../output.ts"
import { root } from "../root.ts"
import { withStation } from "../runtime.ts"
import { readReleaseChanges, releaseHistoryMinutes } from "./release-sources.ts"

const filters = {
  app: Flag.String("app").pipe(Flag.optional),
  environment: Flag.String("environment").pipe(Flag.optional),
  project: Flag.String("project").pipe(Flag.optional),
  days: Flag.Int("days").pipe(Flag.withDefault(30)),
  limit: Flag.Int("limit").pipe(Flag.withDefault(50)),
}

const printChanges = (changes: ReadonlyArray<StationApi.ReleaseChange>) =>
  changes.length
    ? renderTable(
        ["TIME (UTC)", "SERVICE", "ENVIRONMENT", "KIND", "RELEASE", "SOURCE"],
        changes.map((change) => [
          new Date(change.occurredAt).toISOString(),
          change.project ?? change.projectId,
          change.environment,
          change.kind,
          change.release,
          change.source,
        ]),
      )
    : "No changes recorded"

const record = Command.make(
  "record",
  {
    project: Argument.String("project"),
    release: Argument.String("release"),
    environment: Flag.String("environment").pipe(Flag.withDefault("production")),
    kind: Flag.Literals("kind", ["deploy", "rollback", "build", "ota", "store", "migration"] as const),
    source: Flag.String("source"),
    externalId: Flag.String("external-id"),
    occurredAt: Flag.Int("occurred-at").pipe(
      Flag.withDescription("Time in epoch milliseconds (defaults to now)"),
      Flag.optional,
    ),
  },
  ({ occurredAt, ...input }) =>
    Effect.gen(function* () {
      const { json } = yield* root
      yield* withStation(
        Effect.gen(function* () {
          const change = yield* (yield* Station).recordChange({
            ...input,
            occurredAt: Option.getOrUndefined(occurredAt),
          })
          yield* Console.log(json ? toJson(change) : printChanges([change]))
        }),
      )
    }),
).pipe(Command.withDescription("Record a change with its stable source ID"))

const ingest = Command.make(
  "import",
  {
    source: Argument.Literals("source", ["forgegraph", "preflight"] as const),
    project: Argument.String("project"),
    environment: Flag.String("environment"),
    app: Flag.String("source-app").pipe(Flag.optional),
    platform: Flag.Literals("platform", ["ios", "android"] as const).pipe(Flag.optional),
    profile: Flag.String("profile").pipe(Flag.optional),
    bundleId: Flag.String("bundle-id").pipe(Flag.optional),
    sinceMinutes: Flag.Int("since-minutes").pipe(
      Flag.withDescription("Import evidence recorded in the last N minutes"),
      Flag.withDefault(releaseHistoryMinutes),
    ),
    includeStore: Flag.Boolean("include-store").pipe(
      Flag.withDescription("Import published Preflight store releases that have no exact build ID"),
      Flag.withDefault(false),
    ),
  },
  ({ source, project, environment, app, platform, profile, bundleId, sinceMinutes, includeStore }) =>
    Effect.gen(function* () {
      const { json } = yield* root
      const binding = Option.all({ app, platform, profile, bundleId })
      if (source === "preflight" && Option.isNone(binding)) {
        return yield* new UsageError({ message: "Preflight needs --source-app, --platform, --profile and --bundle-id" })
      }
      if (includeStore && (source !== "preflight" || environment !== "production")) {
        return yield* new UsageError({ message: "--include-store requires Preflight and the production environment" })
      }
      if (sinceMinutes < 1 || sinceMinutes > releaseHistoryMinutes) {
        return yield* new UsageError({ message: `--since-minutes must be between 1 and ${releaseHistoryMinutes}` })
      }
      const now = Date.now()
      const provider = source === "forgegraph" ? source : { ...Option.getOrThrow(binding), includeStore }
      const records = yield* Effect.tryPromise({
        try: async () => {
          if (process.stdin.isTTY) throw new Error("Pipe a provider's JSON output to stdin")
          const chunks: Buffer[] = []
          let size = 0
          for await (const chunk of process.stdin) {
            const bytes = Buffer.from(chunk as Buffer)
            size += bytes.length
            if (size > 8 * 1024 * 1024) throw new Error("Release import exceeds 8 MiB. Filter the provider export first.")
            chunks.push(bytes)
          }
          const data: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"))
          return readReleaseChanges(data, provider, now, sinceMinutes)
        },
        catch: (error) => new UsageError({ message: error instanceof SyntaxError
          ? "Release source returned invalid JSON"
          : error instanceof Error ? error.message : "Could not read releases" }),
      })
      yield* withStation(Effect.gen(function* () {
        const station = yield* Station
        const rows = yield* Effect.forEach(records, (record) =>
          station.recordChange({ project, environment, source, ...record }), { concurrency: 4 })
        yield* Console.log(json ? toJson(rows) : printChanges(rows))
      }))
    }),
).pipe(Command.withDescription("Import deployment or mobile build evidence from a provider export"))

export const changes = Command.make(
  "changes",
  filters,
  ({ app, environment, project, days, limit }) =>
    Effect.gen(function* () {
      const { json } = yield* root
      yield* withStation(
        Effect.gen(function* () {
          const rows = yield* (yield* Station).changes({
            app: Option.getOrUndefined(app),
            environment: Option.getOrUndefined(environment),
            project: Option.getOrUndefined(project),
            days,
            limit,
          })
          yield* Console.log(json ? toJson(rows) : printChanges(rows))
        }),
      )
    }),
).pipe(Command.withDescription("List recorded release changes"), Command.withSubcommands([record, ingest]))

const percent = (value: number | null) =>
  value === null ? "—" : `${(value * 100).toFixed(2)}%`

export const releases = Command.make(
  "releases",
  filters,
  ({ app, environment, project, days, limit }) =>
    Effect.gen(function* () {
      const { json } = yield* root
      yield* withStation(
        Effect.gen(function* () {
          const rows = yield* (yield* Station).releases({
            app: Option.getOrUndefined(app),
            environment: Option.getOrUndefined(environment),
            project: Option.getOrUndefined(project),
            days,
            limit,
          })
          yield* Console.log(
            json
              ? toJson(rows)
              : rows.length
                ? renderTable(
                    ["SERVICE", "ENVIRONMENT", "RELEASE", "SESSIONS", "CRASH-FREE", "ADOPTION"],
                    rows.map((release) => [
                      release.project,
                      release.environment,
                      release.release,
                      release.started,
                      percent(release.crashFreeRate),
                      percent(release.adoption),
                    ]),
                  )
                : "No release telemetry recorded",
          )
        }),
      )
    }),
).pipe(Command.withDescription("Show release health and adoption from SDK sessions"))
