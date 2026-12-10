import { Station, type StationApi, type StationError } from "@kvwn/core"
import { Console, Effect, Option } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { renderTable, toJson } from "../output.ts"
import { root } from "../root.ts"
import { withStation } from "../runtime.ts"
import { importCatalogue, onboardApp } from "./catalogue-import.ts"

function print<A>(
  run: (client: Station["Service"]) => Effect.Effect<A, StationError>,
  render: (result: A) => string,
) {
  return Effect.gen(function* () {
    const { json } = yield* root
    yield* withStation(
      Effect.gen(function* () {
        const result = yield* run(yield* Station)
        yield* Console.log(json ? toJson(result) : render(result))
      }),
    )
  })
}

function renderApp(app: StationApi.AppSummary): string {
  const lines = [`${app.name} (${app.slug})`]
  if (app.services.length === 0) lines.push("  No services")
  for (const service of app.services) {
    const platform = service.platform === null ? "" : ` · ${service.platform}`
    lines.push(`  ${service.slug}${platform}`)
    for (const cell of service.environments) {
      const state =
        cell.pausedUntil !== null
          ? `paused until ${new Date(cell.pausedUntil).toISOString()}`
          : cell.activeKeys === 0
            ? "no active DSN"
            : reportLabel[cell.reportState ?? (cell.lastReportHour === null ? "awaiting" : "observed")]
      lines.push(
        `    ${cell.environment}  ${state}  ·  ${cell.acceptedToday}/${cell.eventsPerDay} errors today`,
      )
    }
  }
  return lines.join("\n")
}

const reportLabel = {
  awaiting: "awaiting telemetry",
  observed: "reporting",
  before_cutover: "before cutover",
  cutover_hour: "cutover hour",
}

const appSlug = Argument.String("app").pipe(Argument.withDescription("App slug"))
const serviceRef = Argument.String("service").pipe(
  Argument.withDescription("Service slug or numeric project ID"),
)

const show = Command.make("show", { app: appSlug }, ({ app }) =>
  print((s) => s.app(app), renderApp),
).pipe(Command.withDescription("Show an app's services and environments"))

const create = Command.make(
  "create",
  { app: appSlug, name: Flag.String("name").pipe(Flag.optional) },
  ({ app, name }) =>
    print((s) => s.createApp({ slug: app, name: Option.getOrUndefined(name) }), renderApp),
).pipe(Command.withDescription("Create an app (admin)"))

const attach = Command.make("attach", { app: appSlug, service: serviceRef }, ({ app, service }) =>
  print((s) => s.attachService(service, app), renderApp),
).pipe(Command.withDescription("Move a service under an app while keeping its DSNs (admin)"))

const policy = Command.make(
  "policy",
  {
    app: appSlug,
    environment: Flag.String("environment").pipe(Flag.withDefault("production")),
    alerts: Flag.Literals("alerts", ["enabled", "disabled"]).pipe(Flag.optional),
    retention: Flag.Int("raw-retention-days").pipe(Flag.optional),
  },
  ({ app, environment, alerts, retention }) => {
    const input = {
      ...(Option.isSome(alerts) ? { alertsEnabled: alerts.value === "enabled" } : {}),
      ...(Option.isSome(retention) ? { rawRetentionDays: retention.value } : {}),
    }
    return print((station) => Option.isNone(alerts) && Option.isNone(retention)
      ? station.environmentPolicy(app, environment)
      : station.setEnvironmentPolicy(app, environment, input),
    (value) => `${value.app}/${value.environment} · email ${value.alertsEnabled ? "enabled" : "disabled"} · ${value.rawRetentionDays} days raw retention`)
  },
).pipe(Command.withDescription("Read or update an app environment's alert and retention policy"))

export const apps = Command.make("apps", {}, () =>
  print(
    (s) => s.apps,
    (list) => (list.length === 0 ? "No apps" : list.map(renderApp).join("\n\n")),
  ),
).pipe(
  Command.withDescription("List the station's apps"),
  Command.withSubcommands([show, create, attach, policy, importCatalogue, onboardApp]),
)

function renderKey(key: StationApi.PinnedKey): string {
  return `${key.environment}  ${key.label}  ${key.active ? key.dsn : `revoked (${key.publicKey})`}`
}

const listKeys = Command.make("list", { service: serviceRef }, ({ service }) =>
  print(
    (s) => s.keys(service),
    (list) => (list.length === 0 ? "No DSNs" : list.map(renderKey).join("\n")),
  ),
).pipe(Command.withDescription("List a service's DSNs"))

const createKey = Command.make(
  "create",
  {
    service: serviceRef,
    environment: Argument.String("environment"),
    label: Flag.String("label").pipe(Flag.optional),
    eventsPerDay: Flag.Int("events-per-day").pipe(Flag.optional),
  },
  ({ service, environment, label, eventsPerDay }) =>
    print(
      (s) =>
        s.createKey(service, {
          environment,
          label: Option.getOrUndefined(label),
          eventsPerDay: Option.getOrUndefined(eventsPerDay),
        }),
      renderKey,
    ),
).pipe(Command.withDescription("Issue a DSN pinned to an environment (admin)"))

const revokeKey = Command.make(
  "revoke",
  { service: serviceRef, key: Argument.String("public-key") },
  ({ service, key }) => print((s) => s.revokeKey(service, key), renderKey),
).pipe(Command.withDescription("Revoke a DSN key (admin)"))

export const keys = Command.make("keys").pipe(
  Command.withDescription("Manage a service's environment-specific DSNs"),
  Command.withSubcommands([listKeys, createKey, revokeKey]),
)

const recordCoverage = Command.make(
  "record",
  {
    service: serviceRef,
    environment: Argument.String("environment"),
    destination: Argument.Literals("destination", ["kvwn", "sentry", "unknown"] as const),
  },
  ({ service, environment, destination }) =>
    print((s) => s.recordDestination(service, environment, destination), renderApp),
).pipe(Command.withDescription("Record a deployed telemetry destination (admin)"))

export const coverage = Command.make("coverage", {}, () =>
  print(
    (s) =>
      s.apps.pipe(
        Effect.map((apps) =>
          apps.flatMap((app) =>
            app.services.flatMap((service) =>
              service.environments.map((cell) => ({
                app: app.slug,
                service: service.slug,
                environment: cell.environment,
                destination: cell.destination ?? "unknown",
                configuredAt: cell.configuredAt ?? null,
                lastReportHour: cell.lastReportHour,
                reportState: cell.reportState ?? (cell.lastReportHour === null ? "awaiting" : "observed"),
              })),
            ),
          ),
        ),
      ),
    (rows) =>
      rows.length === 0
        ? "No services"
        : renderTable(
            ["APP", "SERVICE", "ENVIRONMENT", "DESTINATION", "REPORT STATUS", "LAST REPORT (UTC)"],
            rows.map((row) => [
              row.app,
              row.service,
              row.environment,
              row.destination,
              reportLabel[row.reportState],
              row.lastReportHour === null
                ? "—"
                : new Date(row.lastReportHour).toISOString(),
            ]),
          ),
  ),
).pipe(
  Command.withDescription("Show configured destinations and whether KVWN has received telemetry"),
  Command.withSubcommands([recordCoverage]),
)
