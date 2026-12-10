import { Station } from "@kvwn/core"
import { Console, Effect, Option } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { renderTable, toJson } from "../output.ts"
import { root } from "../root.ts"
import { withStation } from "../runtime.ts"

const bind = Command.make(
  "bind",
  {
    script: Argument.String("worker"),
    project: Argument.String("project"),
    environment: Flag.String("environment").pipe(Flag.withDefault("production")),
  },
  ({ script, project, environment }) => withStation(Effect.gen(function* () {
    const { json } = yield* root
    const bound = yield* (yield* Station).bindWorkerMetrics(script, project, environment)
    yield* Console.log(json ? toJson(bound) : `${bound.script} · ${bound.app}/${bound.environment}`)
  })),
).pipe(Command.withDescription("Link a Cloudflare Worker to a station service (admin)"))

const ms = (value: number | null) => value === null ? "—" : `${(value / 1000).toFixed(1)} ms`

const bindResource = Command.make(
  "bind-resource",
  {
    kind: Argument.Literals("kind", ["queue", "d1"]),
    id: Argument.String("id"),
    name: Argument.String("name"),
    project: Argument.String("project"),
    environment: Flag.String("environment").pipe(Flag.withDefault("production")),
  },
  (input) => withStation(Effect.gen(function* () {
    const { json } = yield* root
    const bound = yield* (yield* Station).bindResourceMetrics(input)
    yield* Console.log(json ? toJson(bound) : `${bound.name} · ${bound.app}/${bound.environment}`)
  })),
).pipe(Command.withDescription("Link a Cloudflare Queue or D1 database to a station service (admin)"))

const resources = Command.make(
  "resources",
  {
    app: Flag.String("app").pipe(Flag.optional),
    environment: Flag.String("environment").pipe(Flag.optional),
    kind: Flag.Literals("kind", ["queue", "d1"]).pipe(Flag.optional),
    days: Flag.Int("days").pipe(Flag.withDefault(7)),
    limit: Flag.Int("limit").pipe(Flag.withDefault(200)),
  },
  ({ app, environment, kind, days, limit }) => withStation(Effect.gen(function* () {
    const { json } = yield* root
    const data = yield* (yield* Station).resourceMetrics({
      app: Option.getOrUndefined(app), environment: Option.getOrUndefined(environment),
      kind: Option.getOrUndefined(kind), days, limit,
    })
    yield* Console.log(json ? toJson(data) : data.samples.length
      ? renderTable(["RESOURCE", "SERVICE", "ENVIRONMENT", "PERIOD (UTC)", "METRICS"],
          data.samples.map((row) => [
            row.name, row.project, row.environment,
            new Date(row.start).toISOString().slice(0, row.period === "day" ? 10 : 16),
            Object.entries(row.values).filter(([, value]) => value !== null)
              .map(([key, value]) => `${key}=${value}`).join(" "),
          ]))
      : "No Queue or D1 analytics collected for this window")
  })),
).pipe(Command.withDescription("Read hosted Queue and D1 metrics"))

export const metrics = Command.make(
  "metrics",
  {
    app: Flag.String("app").pipe(Flag.optional),
    environment: Flag.String("environment").pipe(Flag.optional),
    days: Flag.Int("days").pipe(Flag.withDefault(1)),
  },
  ({ app, environment, days }) => withStation(Effect.gen(function* () {
    const { json } = yield* root
    const data = yield* (yield* Station).workerMetrics(
      Option.getOrUndefined(app), Option.getOrUndefined(environment), days,
    )
    yield* Console.log(json ? toJson(data) : data.hourly.length
      ? renderTable(["WORKER", "ENVIRONMENT", "HOUR (UTC)", "INVOCATIONS", "ERRORS", "WALL P95", "CPU P99"],
          data.hourly.map((row) => [
            row.script, row.environment, new Date(row.hour).toISOString(),
            row.requests, row.errors, ms(row.wallP95Us), ms(row.cpuP99Us),
          ]))
      : "No Worker analytics collected for this window")
  })),
).pipe(
  Command.withDescription("Read hosted Cloudflare Worker, Queue and D1 metrics"),
  Command.withSubcommands([bind, resources, bindResource]),
)
