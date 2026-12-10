import { Station, type StationApi } from "@kvwn/core"
import { Console, Effect, Option } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { renderTable, toJson } from "../output.ts"
import { root } from "../root.ts"
import { withStation } from "../runtime.ts"

const printChecks = (checks: ReadonlyArray<StationApi.Monitor>): string =>
  checks.length === 0
    ? "No checks"
    : renderTable(
        ["ID", "APP", "ENVIRONMENT", "CHECK", "STATUS", "HTTP", "LATENCY"],
        checks.map((check) => [
          check.id,
          check.app,
          check.environment,
          check.slug,
          check.enabled ? check.status : "disabled",
          check.lastStatusCode ?? "—",
          check.lastLatencyMs === null ? "—" : `${check.lastLatencyMs} ms`,
        ]),
      )

const add = Command.make(
  "add",
  {
    app: Argument.String("app"),
    slug: Argument.String("slug"),
    url: Argument.String("url"),
    environment: Flag.String("environment").pipe(Flag.withDefault("production")),
  },
  (input) =>
    Effect.gen(function* () {
      const { json } = yield* root
      yield* withStation(
        Effect.gen(function* () {
          const result = yield* (yield* Station).addCheck(input)
          yield* Console.log(json ? toJson(result) : printChecks([result]))
        }),
      )
    }),
).pipe(Command.withDescription("Add an HTTPS uptime check (admin)"))

const show = Command.make("show", { id: Argument.Int("id") }, ({ id }) =>
  Effect.gen(function* () {
    const { json } = yield* root
    yield* withStation(
      Effect.gen(function* () {
        const result = yield* (yield* Station).check(id)
        if (json) return yield* Console.log(toJson(result))
        const history =
          result.outages.length === 0
            ? "No outages"
            : renderTable(
                ["OUTAGE START (UTC)", "RECOVERY (UTC)"],
                result.outages.map((outage) => [
                  new Date(outage.startedAt).toISOString(),
                  outage.recoveredAt === null
                    ? "ongoing"
                    : new Date(outage.recoveredAt).toISOString(),
                ]),
              )
        yield* Console.log(`${printChecks([result])}\n\n${history}`)
      }),
    )
  }),
).pipe(Command.withDescription("Show an uptime check and recent outages"))

export const checks = Command.make(
  "checks",
  {
    app: Flag.String("app").pipe(Flag.optional),
  },
  ({ app }) =>
    Effect.gen(function* () {
      const { json } = yield* root
      yield* withStation(
        Effect.gen(function* () {
          const result = yield* (yield* Station).checks(Option.getOrUndefined(app))
          yield* Console.log(json ? toJson(result) : printChecks(result))
        }),
      )
    }),
).pipe(Command.withDescription("Show HTTPS uptime checks"), Command.withSubcommands([add, show]))
