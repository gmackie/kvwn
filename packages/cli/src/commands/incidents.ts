import { readFile } from "node:fs/promises"
import { Station, type StationApi } from "@kvwn/core"
import { Console, Effect, Option } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { UsageError } from "../errors.ts"
import { renderTable, toJson } from "../output.ts"
import { root } from "../root.ts"
import { withStation } from "../runtime.ts"

const utc = (timestamp: number) => new Date(timestamp).toISOString()
const print = (incidents: ReadonlyArray<StationApi.Incident>) =>
  incidents.length
    ? renderTable(["ID", "APP", "ENVIRONMENT", "SEVERITY", "STATE", "TITLE"],
        incidents.map((incident) => [
          incident.id, incident.app, incident.environment, `SEV${incident.severity}`,
          incident.state, incident.title,
        ]),
      )
    : "No incidents found"

const show = Command.make("show", { id: Argument.Int("id") }, ({ id }) =>
  withStation(
    Effect.gen(function* () {
      const { json } = yield* root
      const incident = yield* (yield* Station).incident(id)
      if (json) return yield* Console.log(toJson(incident))
      const timeline = renderTable(["TIME (UTC)", "ACTION", "ACTOR", "DETAILS"],
        incident.timeline.map((row) => [utc(row.occurredAt), row.kind, row.actor, row.detail]))
      const changes = incident.changes.length
        ? renderTable(["TIME (UTC)", "SERVICE", "CHANGE", "RELEASE", "LINKED TO ALERT"],
            incident.changes.map((row) => [utc(row.occurredAt), row.project, row.kind, row.release, row.linkedToAlert ? "yes" : null]))
        : "No preceding changes recorded"
      const context = [
        print([incident]),
        incident.runbook ? `Runbook\n${incident.runbook.instructions}` : null,
        incident.rollback ? `Candidate deployment ${incident.rollback.release}\n${incident.rollback.command}` : null,
        timeline,
        changes,
      ]
      yield* Console.log(context.filter((section) => section !== null).join("\n\n"))
    }),
  ),
).pipe(Command.withDescription("Show the incident timeline and related evidence"))

const review = Command.make("review", { id: Argument.Int("id") }, ({ id }) =>
  withStation(Effect.gen(function* () {
    const { json } = yield* root
    const draft = yield* (yield* Station).incidentReview(id)
    yield* Console.log(json ? toJson(draft) : draft.markdown)
  })),
).pipe(Command.withDescription("Draft an incident review from its timeline and measured timings"))

const open = Command.make(
  "open",
  {
    app: Argument.String("app"),
    title: Argument.String("title"),
    severity: Flag.Int("severity").pipe(Flag.withDefault(2)),
    environment: Flag.String("environment").pipe(Flag.withDefault("production")),
  },
  (input) => withStation(
    Effect.gen(function* () {
      const { json } = yield* root
      const incident = yield* (yield* Station).openIncident(input)
      yield* Console.log(json ? toJson(incident) : print([incident]))
    }),
  ),
).pipe(Command.withDescription("Open an incident for an app environment"))

const action = (kind: "acknowledge" | "resolve" | "note") =>
  Command.make(
    kind,
    { id: Argument.Int("id"), detail: Flag.String("detail").pipe(Flag.optional) },
    ({ id, detail }) => withStation(
      Effect.gen(function* () {
        const { json } = yield* root
        const entry = yield* (yield* Station).updateIncident(id, kind, Option.getOrUndefined(detail))
        yield* Console.log(json ? toJson(entry) : `${entry.kind} · ${entry.actor}`)
      }),
    ),
  )

const runbookFlags = {
  app: Argument.String("app"),
  environment: Flag.String("environment").pipe(Flag.withDefault("production")),
}

const runbook = Command.make("runbook", runbookFlags, ({ app, environment }) =>
  withStation(Effect.gen(function* () {
    const { json } = yield* root
    const row = yield* (yield* Station).runbook(app, environment)
    yield* Console.log(json ? toJson(row) : row?.instructions ?? "No runbook saved")
  })),
).pipe(
  Command.withDescription("Read an app environment's incident runbook"),
  Command.withSubcommands([
    Command.make("set", { ...runbookFlags, file: Argument.String("file") }, ({ app, environment, file }) =>
      withStation(Effect.gen(function* () {
        const { json } = yield* root
        const instructions = yield* Effect.tryPromise({
          try: () => readFile(file, "utf8"),
          catch: () => new UsageError({ message: `Could not read runbook file: ${file}` }),
        })
        const row = yield* (yield* Station).setRunbook(app, environment, instructions)
        yield* Console.log(json ? toJson(row) : `Runbook saved for ${app}/${environment}`)
      })),
    ).pipe(Command.withDescription("Save a plain-text runbook for an app environment")),
  ]),
)

export const incidents = Command.make(
  "incidents",
  {
    app: Flag.String("app").pipe(Flag.optional),
    environment: Flag.String("environment").pipe(Flag.optional),
    all: Flag.Boolean("all"),
  },
  ({ app, environment, all }) => withStation(
    Effect.gen(function* () {
      const { json } = yield* root
      const rows = yield* (yield* Station).incidents(
        Option.getOrUndefined(app), Option.getOrUndefined(environment), all,
      )
      yield* Console.log(json ? toJson(rows) : print(rows))
    }),
  ),
).pipe(
  Command.withDescription("List incidents and record triage actions"),
  Command.withSubcommands([show, review, open, runbook, action("acknowledge"), action("note"), action("resolve")]),
)
