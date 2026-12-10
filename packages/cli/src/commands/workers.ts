import {
  DEFAULT_WINDOW_MS,
  type FleetStat,
  resolveWorker,
  Telemetry,
  type WorkerSettings,
  type WorkerSummary,
  Workers,
} from "@kvwn/core"
import { Console, Effect, Option } from "effect"
import { Argument, Command } from "effect/cli"
import { relativeTime, renderTable, toJson, truncate } from "../output.ts"
import { root } from "../root.ts"
import { withApi } from "../runtime.ts"

export type FleetStats = ReadonlyMap<string, FleetStat> | undefined

const errorRate = (s: FleetStat): string =>
  s.requests === 0 ? "0%" : `${((s.errors / s.requests) * 100).toFixed(1)}%`

export const renderWorkersTable = (
  workers: ReadonlyArray<WorkerSummary>,
  now = new Date(),
  stats?: FleetStats,
) =>
  renderTable(
    [
      "NAME",
      "MODIFIED",
      "COMPAT",
      "HANDLERS",
      "ASSETS",
      "FROM",
      "REQ(1h)",
      "ERR(1h)",
      "ERR%",
      "P99",
    ],
    workers.map((w) => {
      const s = stats?.get(w.name)
      return [
        w.name,
        relativeTime(w.modifiedOn, now),
        w.compatibilityDate,
        truncate(w.handlers.join(","), 28),
        w.hasAssets ? "yes" : "",
        w.lastDeployedFrom,
        s?.requests,
        s?.errors,
        s ? errorRate(s) : undefined,
        s?.p99Ms !== undefined ? `${Math.round(s.p99Ms)}ms` : undefined,
      ]
    }),
  )

/** Fleet stats for the last hour; degrades to undefined (with a stderr hint) on failure. */
const fleetStatsOrHint = Effect.gen(function* () {
  const now = Date.now()
  return yield* (yield* Telemetry)
    .fleetStats({ from: now - DEFAULT_WINDOW_MS, to: now })
    .pipe(
      Effect.catchTag("CloudflareApiError", (e) =>
        Console.error(
          e.isAuthError
            ? "kvwn: telemetry columns unavailable: the token cannot read Workers Observability (set CLOUDFLARE_API_TOKEN to a token with Workers Observability: Read)"
            : `kvwn: telemetry columns unavailable: ${e.message}`,
        ).pipe(Effect.as(undefined)),
      ),
    )
})

export const renderSettings = (name: string, s: WorkerSettings) => {
  const lines = [
    `worker:          ${name}`,
    `compat date:     ${s.compatibilityDate ?? "-"}`,
    `compat flags:    ${s.compatibilityFlags.join(", ") || "-"}`,
    `usage model:     ${s.usageModel ?? "-"}`,
    `observability:   ${s.observability.enabled ? `enabled (sampling ${s.observability.headSamplingRate ?? 1})` : "disabled"}`,
    `logpush:         ${s.logpush ? "yes" : "no"}`,
    `tail consumers:  ${s.tailConsumers.join(", ") || "-"}`,
    "",
    "bindings:",
    ...s.bindings.map((b) => {
      const extra = Object.entries(b)
        .filter(([k]) => k !== "name" && k !== "type")
        .map(([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`)
        .join(" ")
      return `  ${b.name.padEnd(32)} ${b.type}${extra ? `  ${extra}` : ""}`
    }),
  ]
  return lines.join("\n")
}

const show = Command.make(
  "show",
  { name: Argument.String("name").pipe(Argument.withDescription("Worker script name")) },
  ({ name }) =>
    Effect.gen(function* () {
      const { json, account } = yield* root
      yield* withApi(Option.getOrUndefined(account))(
        Effect.gen(function* () {
          const workers = yield* Workers
          const worker = yield* resolveWorker(name)
          const s = yield* workers.settings(worker)
          yield* Console.log(json ? toJson({ name: worker, ...s }) : renderSettings(worker, s))
        }),
      )
    }),
).pipe(Command.withDescription("Show settings, bindings, and observability config for a worker"))

export const workers = Command.make("workers", {}, () =>
  Effect.gen(function* () {
    const { json, account } = yield* root
    yield* withApi(Option.getOrUndefined(account))(
      Effect.gen(function* () {
        const [list, stats] = yield* Effect.all([(yield* Workers).list, fleetStatsOrHint], {
          concurrency: 2,
        })
        const sorted = [...list].sort((a, b) => b.modifiedOn.localeCompare(a.modifiedOn))
        if (json) {
          yield* Console.log(toJson(sorted.map((w) => ({ ...w, stats: stats?.get(w.name) }))))
        } else {
          yield* Console.log(renderWorkersTable(sorted, new Date(), stats))
        }
      }),
    )
  }),
).pipe(Command.withDescription("List workers in the account"), Command.withSubcommands([show]))
