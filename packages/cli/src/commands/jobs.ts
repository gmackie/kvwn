import { Station, type StationApi } from "@kvwn/core"
import { Console, Effect, Option } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { renderTable, toJson } from "../output.ts"
import { root } from "../root.ts"
import { withStation } from "../runtime.ts"

const utc = (timestamp: number | null) =>
  timestamp === null ? "—" : new Date(timestamp).toISOString()
const printJobs = (jobs: ReadonlyArray<StationApi.JobMonitor>) =>
  jobs.length
    ? renderTable(
        ["ID", "APP", "ENVIRONMENT", "JOB", "STATE", "LAST CHECK-IN (UTC)", "DEADLINE (UTC)"],
        jobs.map((job) => [
          job.id, job.app, job.environment, job.slug, job.enabled ? job.state : "disabled",
          utc(job.lastCheckInAt), utc(job.deadlineAt),
        ]),
      )
    : "No scheduled jobs configured"

const add = Command.make(
  "add",
  {
    app: Argument.String("app"),
    slug: Argument.String("slug"),
    environment: Flag.String("environment").pipe(Flag.withDefault("production")),
    intervalMinutes: Flag.Int("interval-minutes"),
    graceMinutes: Flag.Int("grace-minutes").pipe(Flag.withDefault(5)),
    runtimeMinutes: Flag.Int("runtime-minutes").pipe(Flag.withDefault(15)),
    sdkProject: Flag.String("sdk-project").pipe(Flag.optional),
  },
  ({ sdkProject, ...input }) =>
    withStation(
      Effect.gen(function* () {
        const { json } = yield* root
        const job = yield* (yield* Station).addJob({
          ...input, sdkProject: Option.getOrUndefined(sdkProject),
        })
        yield* Console.log(json ? toJson(job) : printJobs([job]))
      }),
    ),
).pipe(Command.withDescription("Register a scheduled job for an app environment (admin)"))

const show = Command.make("show", { id: Argument.Int("id") }, ({ id }) =>
  withStation(
    Effect.gen(function* () {
      const { json } = yield* root
      const job = yield* (yield* Station).job(id)
      const history = job.history.length
        ? renderTable(["RUN", "STATE", "STARTED (UTC)", "FINISHED (UTC)"],
            job.history.map((run) => [run.runId, run.status, utc(run.startedAt), utc(run.finishedAt)]))
        : "No runs recorded"
      yield* Console.log(json ? toJson(job) : `${printJobs([job])}\n\n${history}`)
    }),
  ),
)

const ping = Command.make(
  "ping",
  {
    id: Argument.Int("id"),
    runId: Argument.String("run-id"),
    status: Flag.Literals("status", ["running", "ok", "error"] as const).pipe(Flag.withDefault("ok")),
  },
  ({ id, runId, status }) => withStation(
    Effect.gen(function* () {
      const { json } = yield* root
      const run = yield* (yield* Station).checkInJob(id, runId, status)
      yield* Console.log(json ? toJson(run) : `${run.runId} ${run.status}`)
    }),
  ),
).pipe(Command.withDescription("Report a run with a stable ID and its state"))

const enable = (name: "pause" | "resume", enabled: boolean) =>
  Command.make(name, { id: Argument.Int("id") }, ({ id }) =>
    withStation(
      Effect.gen(function* () {
        const { json } = yield* root
        const job = yield* (yield* Station).setJobEnabled(id, enabled)
        yield* Console.log(json ? toJson(job) : printJobs([job]))
      }),
    ),
  )

export const jobs = Command.make(
  "jobs",
  { app: Flag.String("app").pipe(Flag.optional), environment: Flag.String("environment").pipe(Flag.optional) },
  ({ app, environment }) => withStation(
    Effect.gen(function* () {
      const { json } = yield* root
      const rows = yield* (yield* Station).jobs(
        Option.getOrUndefined(app), Option.getOrUndefined(environment),
      )
      yield* Console.log(json ? toJson(rows) : printJobs(rows))
    }),
  ),
).pipe(
  Command.withDescription("Monitor scheduled jobs and inspect check-ins"),
  Command.withSubcommands([add, show, ping, enable("pause", false), enable("resume", true)]),
)
