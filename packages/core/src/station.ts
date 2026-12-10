/**
 * The client for the station, kvwn's deployed error tracker.
 *
 * Where it is and how to sign in come from, in order: `KVWN_STATION_URL` and
 * `KVWN_STATION_TOKEN`; then `station.url` in `~/.kvwn/config.json` and the token in
 * `~/.kvwn/station-token`. The token has its own file so that it can be readable only by its
 * owner, which the config file is not.
 */

import { Context, Effect, FileSystem, Layer, Schema } from "effect"
import { HttpClient, HttpClientRequest } from "effect/http"
import type { ResultSchema } from "./cloudflare/api.ts"
import {
  ApiErrorBody,
  AppSummary,
  type ChangeKind,
  EnvironmentPolicy,
  EventDetail,
  Incident,
  IncidentBundle,
  IncidentDetail,
  IncidentReview,
  IncidentTimelineEntry,
  Insight,
  IssueDetail,
  IssuePage,
  JobDetail,
  JobMonitor,
  JobRun,
  Monitor,
  MonitorDetail,
  Objective,
  PinnedKey,
  ProjectSummary,
  ReleaseChange,
  ReleaseHealth,
  ResourceMetrics,
  ResourceMetricsBinding,
  Runbook,
  SourceMapFile,
  type TelemetryDestination,
  UsageRow,
  Whoami,
  WorkerMetrics,
  WorkerMetricsBinding,
} from "./api/station.ts"
import { KvwnConfigStore } from "./config.ts"

export const STATION_LOGIN_HINT =
  "run `kvwn station login <url>` with a token on stdin, or set KVWN_STATION_URL and KVWN_STATION_TOKEN"

/** The station could not be reached, refused the token, or answered with an error. */
export class StationError extends Schema.TaggedError<StationError>()("StationError", {
  /** The HTTP status, or 0 when no request was made or none got through. */
  status: Schema.Number,
  message: Schema.String,
  hint: Schema.optional(Schema.String),
  endpoint: Schema.String,
}) {
  get isAuthError(): boolean {
    return this.status === 401 || this.status === 403 || (this.status === 0 && this.endpoint === "")
  }
}

export interface StationTarget {
  readonly url: string
  readonly token: string
  /** Where each came from, for `kvwn doctor`: `env` or `config`. */
  readonly source: "env" | "config"
}

export const stationTokenPath = (root: string): string => `${root}/station-token`

export interface IssueQuery {
  readonly app?: string | undefined
  readonly environment?: string | undefined
  readonly project?: string | undefined
  readonly status?: "unresolved" | "resolved" | "ignored" | "all" | undefined
  readonly query?: string | undefined
  readonly limit?: number | undefined
  readonly before?: string | undefined
}

export interface ReleaseQuery {
  readonly app?: string | undefined
  readonly environment?: string | undefined
  readonly project?: string | undefined
  readonly days?: number | undefined
  readonly limit?: number | undefined
}

export interface StationShape {
  /** Where the station is and which token is used; fails when neither is set up. */
  readonly target: Effect.Effect<StationTarget, StationError>
  readonly whoami: Effect.Effect<Whoami, StationError>
  readonly checks: (app?: string) => Effect.Effect<ReadonlyArray<Monitor>, StationError>
  readonly incidents: (
    app?: string, environment?: string, includeResolved?: boolean,
  ) => Effect.Effect<ReadonlyArray<Incident>, StationError>
  readonly objectives: (app?: string, environment?: string) => Effect.Effect<ReadonlyArray<Objective>, StationError>
  readonly insights: (
    app?: string, environment?: string, includeClosed?: boolean,
  ) => Effect.Effect<ReadonlyArray<Insight>, StationError>
  readonly workerMetrics: (
    app?: string, environment?: string, days?: number,
  ) => Effect.Effect<WorkerMetrics, StationError>
  readonly bindWorkerMetrics: (
    script: string, project: string, environment: string,
  ) => Effect.Effect<WorkerMetricsBinding, StationError>
  readonly resourceMetrics: (
    query: Pick<ReleaseQuery, "app" | "environment" | "days" | "limit"> &
      { readonly kind?: ResourceMetricsBinding["kind"] | undefined },
  ) => Effect.Effect<ResourceMetrics, StationError>
  readonly bindResourceMetrics: (
    input: Omit<ResourceMetricsBinding, "app">,
  ) => Effect.Effect<ResourceMetricsBinding, StationError>
  readonly incident: (id: number) => Effect.Effect<IncidentDetail, StationError>
  readonly incidentBundle: (id: number) => Effect.Effect<IncidentBundle, StationError>
  readonly incidentReview: (id: number) => Effect.Effect<IncidentReview, StationError>
  readonly runbook: (app: string, environment: string) => Effect.Effect<Runbook | null, StationError>
  readonly setRunbook: (app: string, environment: string, instructions: string) => Effect.Effect<Runbook, StationError>
  readonly openIncident: (
    input: Pick<Incident, "app" | "environment" | "severity" | "title">,
  ) => Effect.Effect<Incident, StationError>
  readonly updateIncident: (
    id: number, kind: "acknowledge" | "resolve" | "note", detail?: string,
  ) => Effect.Effect<IncidentTimelineEntry, StationError>
  readonly jobs: (app?: string, environment?: string) => Effect.Effect<ReadonlyArray<JobMonitor>, StationError>
  readonly job: (id: number) => Effect.Effect<JobDetail, StationError>
  readonly addJob: (
    input: Pick<JobMonitor, "app" | "environment" | "slug" | "intervalMinutes" | "graceMinutes" | "runtimeMinutes"> &
      { readonly sdkProject?: string | undefined },
  ) => Effect.Effect<JobMonitor, StationError>
  readonly setJobEnabled: (id: number, enabled: boolean) => Effect.Effect<JobMonitor, StationError>
  readonly checkInJob: (id: number, runId: string, status: JobRun["status"]) => Effect.Effect<JobRun, StationError>
  readonly releases: (query?: ReleaseQuery) => Effect.Effect<ReadonlyArray<ReleaseHealth>, StationError>
  readonly changes: (query?: ReleaseQuery) => Effect.Effect<ReadonlyArray<ReleaseChange>, StationError>
  readonly recordChange: (input: {
    readonly project: string
    readonly environment: string
    readonly release: string
    readonly kind: ChangeKind
    readonly source: string
    readonly externalId: string
    readonly occurredAt?: number | undefined
  }) => Effect.Effect<ReleaseChange, StationError>
  readonly check: (id: number) => Effect.Effect<MonitorDetail, StationError>
  readonly addCheck: (input: {
    readonly app: string
    readonly environment: string
    readonly slug: string
    readonly url: string
  }) => Effect.Effect<Monitor, StationError>
  readonly apps: Effect.Effect<ReadonlyArray<AppSummary>, StationError>
  readonly app: (slug: string) => Effect.Effect<AppSummary, StationError>
  readonly environmentPolicy: (app: string, environment: string) => Effect.Effect<EnvironmentPolicy, StationError>
  readonly setEnvironmentPolicy: (
    app: string, environment: string, policy: Partial<Pick<EnvironmentPolicy, "alertsEnabled" | "rawRetentionDays">>,
  ) => Effect.Effect<EnvironmentPolicy, StationError>
  readonly createApp: (input: {
    readonly slug: string
    readonly name?: string | undefined
  }) => Effect.Effect<AppSummary, StationError>
  readonly attachService: (project: string, app: string) => Effect.Effect<AppSummary, StationError>
  readonly recordDestination: (
    project: string,
    environment: string,
    destination: TelemetryDestination,
  ) => Effect.Effect<AppSummary, StationError>
  readonly keys: (project: string) => Effect.Effect<ReadonlyArray<PinnedKey>, StationError>
  readonly createKey: (
    project: string,
    input: {
      readonly environment: string
      readonly label?: string | undefined
      readonly eventsPerDay?: number | undefined
    },
  ) => Effect.Effect<PinnedKey, StationError>
  readonly revokeKey: (project: string, key: string) => Effect.Effect<PinnedKey, StationError>
  readonly projects: Effect.Effect<ReadonlyArray<ProjectSummary>, StationError>
  readonly createProject: (input: {
    readonly slug: string
    readonly name?: string | undefined
    readonly platform?: string | undefined
    readonly app?: string | undefined
  }) => Effect.Effect<ProjectSummary, StationError>
  readonly issues: (query?: IssueQuery) => Effect.Effect<IssuePage, StationError>
  readonly issue: (project: string, id: string) => Effect.Effect<IssueDetail, StationError>
  readonly setIssueStatus: (
    project: string,
    id: string,
    status: "resolved" | "ignored" | "unresolved",
  ) => Effect.Effect<IssueDetail, StationError>
  readonly event: (project: string, eventId: string) => Effect.Effect<EventDetail, StationError>
  readonly sourceMaps: (
    project: string,
    environment?: string,
    release?: string,
  ) => Effect.Effect<ReadonlyArray<SourceMapFile>, StationError>
  readonly uploadSourceMap: (
    project: string,
    input: { readonly environment: string; readonly release: string; readonly path: string },
    body: Uint8Array,
  ) => Effect.Effect<SourceMapFile, StationError>
  readonly usage: (options?: {
    readonly project?: string | undefined
    readonly environment?: string | undefined
    readonly days?: number | undefined
  }) => Effect.Effect<ReadonlyArray<UsageRow>, StationError>
}

export class Station extends Context.Service<Station, StationShape>()("kvwn/Station") {}

export interface StationEnv {
  readonly KVWN_STATION_URL?: string | undefined
  readonly KVWN_STATION_TOKEN?: string | undefined
}

export const layerStation = (
  env: StationEnv = {
    KVWN_STATION_URL: process.env.KVWN_STATION_URL,
    KVWN_STATION_TOKEN: process.env.KVWN_STATION_TOKEN,
  },
) =>
  Layer.effect(
    Station,
    Effect.gen(function* () {
      const http = yield* HttpClient.HttpClient
      const config = yield* KvwnConfigStore
      const fs = yield* FileSystem.FileSystem

      const notSetUp = (what: string) =>
        new StationError({ status: 0, message: what, hint: STATION_LOGIN_HINT, endpoint: "" })

      const target: StationShape["target"] = Effect.gen(function* () {
        const saved = yield* config.load
        const url = env.KVWN_STATION_URL || saved.station?.url
        if (!url) return yield* notSetUp("no station is configured")
        const fromFile = yield* fs
          .readFileString(stationTokenPath(config.paths.root))
          .pipe(Effect.orElseSucceed(() => ""))
        const token = env.KVWN_STATION_TOKEN || fromFile.trim()
        if (!token) return yield* notSetUp(`no token for the station at ${url}`)
        return {
          url: url.replace(/\/+$/, ""),
          token,
          source: env.KVWN_STATION_TOKEN ? ("env" as const) : ("config" as const),
        }
      })

      const call = <A>(
        method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
        path: string,
        schema: ResultSchema<A>,
        options: {
          readonly query?: Record<string, string | number | undefined>
          readonly body?: unknown
          readonly rawJson?: Uint8Array
        } = {},
      ): Effect.Effect<A, StationError> =>
        Effect.gen(function* () {
          const { url, token } = yield* target
          const full = new URL(`${url}${path}`)
          for (const [key, value] of Object.entries(options.query ?? {})) {
            if (value !== undefined && value !== "") full.searchParams.set(key, String(value))
          }
          const fail = (status: number, message: string, hint?: string) =>
            new StationError({ status, message, hint, endpoint: `${method} ${path}` })
          const base = HttpClientRequest.make(method)(full.toString()).pipe(
            HttpClientRequest.bearerToken(token),
          )
          const request = options.rawJson
            ? base.pipe(HttpClientRequest.bodyUint8Array(options.rawJson, "application/json"))
            : options.body === undefined
              ? base
              : base.pipe(HttpClientRequest.bodyJsonUnsafe(options.body))
          const response = yield* http
            .execute(request)
            .pipe(Effect.mapError((e) => fail(0, `could not reach the station: ${e.message}`)))
          const body = yield* response.json.pipe(
            Effect.mapError(() =>
              fail(response.status, `the station answered HTTP ${response.status} without JSON`),
            ),
          )
          if (response.status >= 400) {
            const problem = Schema.decodeUnknownResult(ApiErrorBody)(body)
            return yield* problem._tag === "Success"
              ? fail(response.status, problem.success.error, problem.success.hint)
              : fail(response.status, `the station answered HTTP ${response.status}`)
          }
          return yield* Schema.decodeUnknownEffect(schema)(body).pipe(
            Effect.mapError((e) =>
              fail(
                response.status,
                `the station's answer was not what this version of kvwn expects: ${e.message}`,
                "the station and the CLI may be different versions",
              ),
            ),
          )
        })

      const issuePath = (project: string, id: string) =>
        `/v1/issues/${encodeURIComponent(project)}/${encodeURIComponent(id)}`
      const projectPath = (project: string) => `/v1/projects/${encodeURIComponent(project)}`

      return {
        target,
        whoami: call("GET", "/v1/whoami", Whoami),
        checks: (app) => call("GET", "/v1/checks", Schema.Array(Monitor), { query: { app } }),
        incidents: (app, environment, includeResolved) => call("GET", "/v1/incidents", Schema.Array(Incident), {
          query: { app, environment, includeResolved: includeResolved ? "true" : undefined },
        }),
        objectives: (app, environment) => call("GET", "/v1/objectives", Schema.Array(Objective), {
          query: { app, environment },
        }),
        insights: (app, environment, includeClosed) => call("GET", "/v1/insights", Schema.Array(Insight), {
          query: { app, environment, includeResolved: includeClosed ? "true" : undefined },
        }),
        workerMetrics: (app, environment, days) => call("GET", "/v1/worker-metrics", WorkerMetrics, {
          query: { app, environment, days },
        }),
        bindWorkerMetrics: (script, project, environment) => call("POST", "/v1/worker-metrics", WorkerMetricsBinding, {
          body: { script, project, environment },
        }),
        resourceMetrics: (query) => call("GET", "/v1/platform-metrics", ResourceMetrics, { query }),
        bindResourceMetrics: (body) => call("POST", "/v1/platform-metrics", ResourceMetricsBinding, { body }),
        incident: (id) => call("GET", `/v1/incidents/${id}`, IncidentDetail),
        incidentBundle: (id) => call("GET", `/v1/incidents/${id}/bundle`, IncidentBundle),
        incidentReview: (id) => call("GET", `/v1/incidents/${id}/review`, IncidentReview),
        runbook: (app, environment) =>
          call("GET", `/v1/apps/${encodeURIComponent(app)}/runbook`, Schema.NullOr(Runbook), { query: { environment } }),
        setRunbook: (app, environment, instructions) =>
          call("PUT", `/v1/apps/${encodeURIComponent(app)}/runbook`, Runbook, {
            query: { environment }, body: { instructions },
          }),
        openIncident: (input) => call("POST", "/v1/incidents", Incident, { body: input }),
        updateIncident: (id, kind, detail) => call("POST", `/v1/incidents/${id}/timeline`, IncidentTimelineEntry, {
          body: { kind, detail },
        }),
        jobs: (app, environment) => call("GET", "/v1/jobs", Schema.Array(JobMonitor), { query: { app, environment } }),
        job: (id) => call("GET", `/v1/jobs/${id}`, JobDetail),
        addJob: (input) => call("POST", "/v1/jobs", JobMonitor, { body: input }),
        setJobEnabled: (id, enabled) => call("PATCH", `/v1/jobs/${id}`, JobMonitor, { body: { enabled } }),
        checkInJob: (id, runId, status) =>
          call("POST", `/v1/jobs/${id}/check-ins`, JobRun, { body: { runId, status } }),
        check: (id) => call("GET", `/v1/checks/${id}`, MonitorDetail),
        addCheck: (input) => call("POST", "/v1/checks", Monitor, { body: input }),
        releases: (query = {}) => call("GET", "/v1/releases", Schema.Array(ReleaseHealth), { query: { ...query } }),
        changes: (query = {}) => call("GET", "/v1/changes", Schema.Array(ReleaseChange), { query: { ...query } }),
        recordChange: (input) => call("POST", "/v1/changes", ReleaseChange, { body: input }),
        apps: call("GET", "/v1/apps", Schema.Array(AppSummary)),
        app: (slug) => call("GET", `/v1/apps/${encodeURIComponent(slug)}`, AppSummary),
        environmentPolicy: (app, environment) => call("GET", `/v1/apps/${encodeURIComponent(app)}/policy`,
          EnvironmentPolicy, { query: { environment } }),
        setEnvironmentPolicy: (app, environment, body) => call("PATCH", `/v1/apps/${encodeURIComponent(app)}/policy`,
          EnvironmentPolicy, { query: { environment }, body }),
        createApp: (input) => call("POST", "/v1/apps", AppSummary, { body: input }),
        attachService: (project, app) =>
          call("PATCH", projectPath(project), AppSummary, { body: { app } }),
        recordDestination: (project, environment, destination) =>
          call(
            "PATCH",
            `${projectPath(project)}/environments/${encodeURIComponent(environment)}`,
            AppSummary,
            {
              body: { destination },
            },
          ),
        keys: (project) => call("GET", `${projectPath(project)}/keys`, Schema.Array(PinnedKey)),
        createKey: (project, input) =>
          call("POST", `${projectPath(project)}/keys`, PinnedKey, { body: input }),
        revokeKey: (project, key) =>
          call("DELETE", `${projectPath(project)}/keys/${encodeURIComponent(key)}`, PinnedKey),
        projects: call("GET", "/v1/projects", Schema.Array(ProjectSummary)),
        createProject: (input) => call("POST", "/v1/projects", ProjectSummary, { body: input }),
        issues: (query = {}) =>
          call("GET", "/v1/issues", IssuePage, {
            query: {
              app: query.app,
              environment: query.environment,
              project: query.project,
              status: query.status,
              query: query.query,
              limit: query.limit,
              before: query.before,
            },
          }),
        issue: (project, id) => call("GET", issuePath(project, id), IssueDetail),
        setIssueStatus: (project, id, status) =>
          call("PATCH", issuePath(project, id), IssueDetail, { body: { status } }),
        event: (project, eventId) =>
          call(
            "GET",
            `/v1/events/${encodeURIComponent(project)}/${encodeURIComponent(eventId)}`,
            EventDetail,
          ),
        sourceMaps: (project, environment, release) =>
          call("GET", `${projectPath(project)}/sourcemaps`, Schema.Array(SourceMapFile), {
            query: { environment, release },
          }),
        uploadSourceMap: (project, query, body) =>
          call("PUT", `${projectPath(project)}/sourcemaps`, SourceMapFile, {
            query,
            rawJson: body,
          }),
        usage: (options = {}) =>
          call("GET", "/v1/usage", Schema.Array(UsageRow), {
            query: {
              project: options.project,
              environment: options.environment,
              days: options.days,
            },
          }),
      }
    }),
  )

/** Remember where the station is and the token for it. The token file is owner-only. */
export const saveStationLogin = (url: string, token: string) =>
  Effect.gen(function* () {
    const config = yield* KvwnConfigStore
    const fs = yield* FileSystem.FileSystem
    yield* config.update((c) => ({ ...c, station: { url: url.replace(/\/+$/, "") } }))
    const path = stationTokenPath(config.paths.root)
    yield* fs.writeFileString(path, `${token.trim()}\n`, { mode: 0o600 })
    // `mode` only applies when the file is created; make sure of it for one that existed.
    yield* fs.chmod(path, 0o600)
    return path
  })
