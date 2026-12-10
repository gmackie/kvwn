import { Station } from "@kvwn/core"
import { Console, Effect, Option } from "effect"
import { Command, Flag } from "effect/cli"
import { renderTable, toJson } from "../output.ts"
import { root } from "../root.ts"
import { withStation } from "../runtime.ts"

const filters = {
  app: Flag.String("app").pipe(Flag.optional),
  environment: Flag.String("environment").pipe(Flag.optional),
}
const percent = (value: number | null) => value === null ? "—" : `${(value * 100).toFixed(2)}%`

export const objectives = Command.make("objectives", filters, ({ app, environment }) =>
  withStation(Effect.gen(function* () {
    const { json } = yield* root
    const rows = yield* (yield* Station).objectives(
      Option.getOrUndefined(app), Option.getOrUndefined(environment),
    )
    yield* Console.log(json ? toJson(rows) : rows.length
      ? renderTable(["APP", "ENVIRONMENT", "SUBJECT", "SIGNAL", "TARGET", "RATE", "BUDGET LEFT", "STATE"],
          rows.map((row) => [
            row.app, row.environment, row.subject, row.kind, percent(row.target), percent(row.rate),
            percent(row.remainingBudget), row.state,
          ]))
      : "No objectives found")
  })),
).pipe(Command.withDescription("Read uptime and crash-free objectives"))

export const insights = Command.make(
  "insights",
  { ...filters, all: Flag.Boolean("all") },
  ({ app, environment, all }) => withStation(Effect.gen(function* () {
    const { json } = yield* root
    const rows = yield* (yield* Station).insights(
      Option.getOrUndefined(app), Option.getOrUndefined(environment), all,
    )
    yield* Console.log(json ? toJson(rows) : rows.length
      ? renderTable(["APP", "ENVIRONMENT", "SUBJECT", "FINDING", "EVIDENCE", "STATE"],
          rows.map((row) => [
            row.app, row.environment, row.subject, row.title, row.evidence,
            row.closedAt === null ? "open" : "closed",
          ]))
      : "No insights found")
  })),
).pipe(Command.withDescription("List evidence of telemetry gaps and reliability problems"))
