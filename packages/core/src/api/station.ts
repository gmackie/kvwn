/**
 * What the station's API answers with, as schemas.
 *
 * The station (`apps/station`) is the deployed part of kvwn: it accepts what Sentry SDKs send and
 * groups errors into issues. Its Worker answers plain JSON; these schemas are the client's side
 * of that contract, and `packages/cli/test/station-contract.test.ts` decodes the Worker's real
 * answers with them, so a change on either side fails a test.
 */

import { Schema } from "effect"

export const Scope = Schema.Literals(["read", "write", "upload", "admin"])
export type Scope = typeof Scope.Type

/** How an issue reads to a person: its stored status, refined by its history. */
export const IssueState = Schema.Literals(["new", "ongoing", "regressed", "resolved", "ignored"])
export type IssueState = typeof IssueState.Type

export const Whoami = Schema.Struct({ scope: Scope, version: Schema.String })
export type Whoami = typeof Whoami.Type

const projectKeyFields = {
  publicKey: Schema.String,
  label: Schema.String,
  active: Schema.Boolean,
  /** What an app sets as its Sentry DSN to report here. */
  dsn: Schema.String,
}
export const ProjectKey = Schema.Struct({
  ...projectKeyFields,
  environment: Schema.optional(Schema.String),
})
export const PinnedKey = Schema.Struct({ ...projectKeyFields, environment: Schema.String })
export type PinnedKey = typeof PinnedKey.Type

export const ProjectSummary = Schema.Struct({
  id: Schema.Number,
  slug: Schema.String,
  name: Schema.String,
  platform: Schema.NullOr(Schema.String),
  createdAt: Schema.Number,
  limits: Schema.Struct({
    eventsPerMinute: Schema.Number,
    issueEventsPerMinute: Schema.Number,
    eventsPerDay: Schema.Number,
    rawPerIssuePerHour: Schema.Number,
  }),
  dropTransactions: Schema.Boolean,
  /** Set while the project is over its daily cap; errors are refused until then. */
  pausedUntil: Schema.NullOr(Schema.Number),
  keys: Schema.Array(ProjectKey),
  /** Error events so far today (UTC). */
  today: Schema.Struct({
    accepted: Schema.Number,
    rateLimited: Schema.Number,
    overQuota: Schema.Number,
  }),
})
export type ProjectSummary = typeof ProjectSummary.Type

export const TelemetryDestination = Schema.Literals(["unknown", "kvwn", "sentry"])
export type TelemetryDestination = typeof TelemetryDestination.Type

export const AppSummary = Schema.Struct({
  slug: Schema.String,
  name: Schema.String,
  environments: Schema.Array(Schema.String),
  services: Schema.Array(
    Schema.Struct({
      id: Schema.Number,
      slug: Schema.String,
      name: Schema.String,
      platform: Schema.NullOr(Schema.String),
      environments: Schema.Array(
        Schema.Struct({
          environment: Schema.String,
          activeKeys: Schema.Number,
          eventsPerDay: Schema.Number,
          acceptedToday: Schema.Number,
          lastReportHour: Schema.NullOr(Schema.Number),
          reportState: Schema.optional(Schema.Literals(["awaiting", "observed", "before_cutover", "cutover_hour"])),
          destination: Schema.optional(TelemetryDestination),
          configuredAt: Schema.optional(Schema.NullOr(Schema.Number)),
          pausedUntil: Schema.NullOr(Schema.Number),
        }),
      ),
    }),
  ),
})
export type AppSummary = typeof AppSummary.Type

export const EnvironmentPolicy = Schema.Struct({
  app: Schema.String,
  environment: Schema.String,
  alertsEnabled: Schema.Boolean,
  rawRetentionDays: Schema.Number,
})
export type EnvironmentPolicy = typeof EnvironmentPolicy.Type

const monitorFields = {
  id: Schema.Number,
  app: Schema.String,
  environment: Schema.String,
  slug: Schema.String,
  url: Schema.String,
  enabled: Schema.Boolean,
  status: Schema.Literals(["unknown", "up", "down"]),
  consecutiveFailures: Schema.Number,
  lastCheckedAt: Schema.NullOr(Schema.Number),
  lastStatusCode: Schema.NullOr(Schema.Number),
  lastLatencyMs: Schema.NullOr(Schema.Number),
}
export const Monitor = Schema.Struct(monitorFields)
export type Monitor = typeof Monitor.Type
export const MonitorDetail = Schema.Struct({
  ...monitorFields,
  hourly: Schema.Array(
    Schema.Struct({
      hour: Schema.Number,
      checks: Schema.Number,
      passed: Schema.Number,
      averageLatencyMs: Schema.Number,
    }),
  ),
  outages: Schema.Array(
    Schema.Struct({
      startedAt: Schema.Number,
      recoveredAt: Schema.NullOr(Schema.Number),
    }),
  ),
})
export type MonitorDetail = typeof MonitorDetail.Type

const jobFields = {
  id: Schema.Number,
  app: Schema.String,
  environment: Schema.String,
  slug: Schema.String,
  enabled: Schema.Boolean,
  state: Schema.Literals(["waiting", "running", "ok", "error", "missed", "timed_out"]),
  intervalMinutes: Schema.Number,
  graceMinutes: Schema.Number,
  runtimeMinutes: Schema.Number,
  deadlineAt: Schema.Number,
  lastCheckInAt: Schema.NullOr(Schema.Number),
}
export const JobMonitor = Schema.Struct(jobFields)
export type JobMonitor = typeof JobMonitor.Type
export const JobRun = Schema.Struct({
  runId: Schema.String,
  status: Schema.Literals(["running", "ok", "error"]),
  startedAt: Schema.Number,
  finishedAt: Schema.NullOr(Schema.Number),
})
export type JobRun = typeof JobRun.Type
export const JobDetail = Schema.Struct({ ...jobFields, history: Schema.Array(JobRun) })
export type JobDetail = typeof JobDetail.Type

const incidentFields = {
  id: Schema.Number,
  app: Schema.String,
  environment: Schema.String,
  severity: Schema.Number,
  state: Schema.Literals(["open", "acknowledged", "resolved"]),
  title: Schema.String,
  owner: Schema.NullOr(Schema.String),
  openedAt: Schema.Number,
  updatedAt: Schema.Number,
  resolvedAt: Schema.NullOr(Schema.Number),
}
export const Incident = Schema.Struct(incidentFields)
export type Incident = typeof Incident.Type
export const IncidentTimelineEntry = Schema.Struct({
  kind: Schema.String,
  actor: Schema.String,
  detail: Schema.String,
  occurredAt: Schema.Number,
})
export type IncidentTimelineEntry = typeof IncidentTimelineEntry.Type
export const Runbook = Schema.Struct({
  app: Schema.String,
  environment: Schema.String,
  instructions: Schema.String,
  updatedBy: Schema.String,
  updatedAt: Schema.Number,
})
export type Runbook = typeof Runbook.Type

export const IncidentDetail = Schema.Struct({
  ...incidentFields,
  acknowledgedAt: Schema.optional(Schema.NullOr(Schema.Number)),
  runbook: Schema.optional(Schema.NullOr(Runbook)),
  rollback: Schema.optional(Schema.NullOr(Schema.Struct({ release: Schema.String, command: Schema.String }))),
  timeline: Schema.Array(IncidentTimelineEntry),
  changes: Schema.Array(Schema.Struct({
    id: Schema.Number,
    project: Schema.String,
    release: Schema.String,
    kind: Schema.String,
    occurredAt: Schema.Number,
    source: Schema.optional(Schema.String),
    externalId: Schema.optional(Schema.String),
    linkedToAlert: Schema.optional(Schema.Boolean),
  })),
  issues: Schema.Array(Schema.Struct({
    id: Schema.String,
    projectId: Schema.Number,
    title: Schema.String,
    events: Schema.Number,
    lastSeen: Schema.Number,
  })),
  checks: Schema.Array(Monitor),
})
export type IncidentDetail = typeof IncidentDetail.Type

export const Objective = Schema.Struct({
  app: Schema.String,
  environment: Schema.String,
  subject: Schema.String,
  kind: Schema.Literals(["uptime", "crash-free", "worker"]),
  target: Schema.Number,
  good: Schema.Number,
  total: Schema.Number,
  newest: Schema.NullOr(Schema.Number),
  rate: Schema.NullOr(Schema.Number),
  remainingBudget: Schema.NullOr(Schema.Number),
  state: Schema.Literals(["insufficient", "meeting", "below"]),
})
export type Objective = typeof Objective.Type
export const Insight = Schema.Struct({
  id: Schema.String,
  app: Schema.String,
  environment: Schema.String,
  kind: Schema.Literals(["coverage", "quota", "objective", "reliability", "performance"]),
  subject: Schema.String,
  title: Schema.String,
  evidence: Schema.String,
  openedAt: Schema.Number,
  lastSeenAt: Schema.Number,
  closedAt: Schema.NullOr(Schema.Number),
})
export type Insight = typeof Insight.Type

const metricBindingFields = {
  script: Schema.String,
  app: Schema.String,
  project: Schema.String,
  environment: Schema.String,
}
export const WorkerMetricsBinding = Schema.Struct(metricBindingFields)
export type WorkerMetricsBinding = typeof WorkerMetricsBinding.Type
const WorkerHour = Schema.Struct({
  ...metricBindingFields,
  hour: Schema.Number,
  requests: Schema.Number,
  errors: Schema.Number,
  cpuTotalUs: Schema.NullOr(Schema.Number),
  cpuP50Us: Schema.NullOr(Schema.Number),
  cpuP99Us: Schema.NullOr(Schema.Number),
  wallP95Us: Schema.NullOr(Schema.Number),
})
export const WorkerMetrics = Schema.Struct({
  bindings: Schema.Array(WorkerMetricsBinding),
  collectedAt: Schema.NullOr(Schema.Number),
  hourly: Schema.Array(WorkerHour),
})
export type WorkerMetrics = typeof WorkerMetrics.Type

export const ResourceMetricKind = Schema.Literals(["queue", "d1"])
export type ResourceMetricKind = typeof ResourceMetricKind.Type
const resourceBindingFields = {
  kind: ResourceMetricKind,
  id: Schema.String,
  name: Schema.String,
  project: Schema.String,
  app: Schema.String,
  environment: Schema.String,
}
export const ResourceMetricsBinding = Schema.Struct(resourceBindingFields)
export type ResourceMetricsBinding = typeof ResourceMetricsBinding.Type
export const ResourceMetrics = Schema.Struct({
  bindings: Schema.Array(ResourceMetricsBinding),
  samples: Schema.Array(Schema.Struct({
    ...resourceBindingFields,
    period: Schema.Literals(["hour", "day"]),
    start: Schema.Number,
    values: Schema.Record(Schema.String, Schema.NullOr(Schema.Number)),
  })),
})
export type ResourceMetrics = typeof ResourceMetrics.Type

export const ChangeKind = Schema.Literals(["deploy", "rollback", "build", "ota", "store", "migration"])
export type ChangeKind = typeof ChangeKind.Type

export const ReleaseChange = Schema.Struct({
  id: Schema.Number,
  projectId: Schema.Number,
  project: Schema.optional(Schema.String),
  environment: Schema.String,
  release: Schema.String,
  kind: ChangeKind,
  source: Schema.String,
  externalId: Schema.String,
  occurredAt: Schema.Number,
})
export type ReleaseChange = typeof ReleaseChange.Type

export const ReleaseHealth = Schema.Struct({
  projectId: Schema.Number,
  project: Schema.String,
  environment: Schema.String,
  release: Schema.String,
  lastSessionHour: Schema.NullOr(Schema.Number),
  lastChangedAt: Schema.NullOr(Schema.Number),
  started: Schema.Number,
  exited: Schema.Number,
  errored: Schema.Number,
  crashed: Schema.Number,
  abnormal: Schema.Number,
  crashFreeRate: Schema.NullOr(Schema.Number),
  adoption: Schema.NullOr(Schema.Number),
})
export type ReleaseHealth = typeof ReleaseHealth.Type

const issueFields = {
  projectId: Schema.Number,
  project: Schema.String,
  id: Schema.String,
  state: IssueState,
  title: Schema.String,
  culprit: Schema.NullOr(Schema.String),
  level: Schema.String,
  platform: Schema.String,
  /** False when the error was never caught: a crash. Null when the SDK did not say. */
  handled: Schema.NullOr(Schema.Boolean),
  events: Schema.Number,
  firstSeen: Schema.Number,
  lastSeen: Schema.Number,
  firstRelease: Schema.NullOr(Schema.String),
  lastRelease: Schema.NullOr(Schema.String),
  regressions: Schema.Number,
}

export const IssueSummary = Schema.Struct(issueFields)
export type IssueSummary = typeof IssueSummary.Type

export const IssuePage = Schema.Struct({
  issues: Schema.Array(IssueSummary),
  /** Pass as `before` to get the next page. Absent on the last page. */
  next: Schema.optional(Schema.String),
})
export type IssuePage = typeof IssuePage.Type

const eventRefFields = {
  eventId: Schema.String,
  timestamp: Schema.Number,
  level: Schema.String,
  release: Schema.NullOr(Schema.String),
  environment: Schema.NullOr(Schema.String),
  title: Schema.String,
}
export const EventRef = Schema.Struct(eventRefFields)
export type EventRef = typeof EventRef.Type

export const IssueDetail = Schema.Struct({
  ...issueFields,
  type: Schema.String,
  value: Schema.String,
  resolvedAt: Schema.NullOr(Schema.Number),
  regressedAt: Schema.NullOr(Schema.Number),
  environments: Schema.optional(
    Schema.Array(
      Schema.Struct({
        environment: Schema.String,
        firstSeen: Schema.Number,
        lastSeen: Schema.Number,
        events: Schema.Number,
      }),
    ),
  ),
  /** Events per hour, oldest first, for the hours that had any. */
  hourly: Schema.Array(Schema.Struct({ hour: Schema.Number, events: Schema.Number })),
  tags: Schema.Record(
    Schema.String,
    Schema.Array(Schema.Struct({ value: Schema.String, events: Schema.Number })),
  ),
  /** The raw events kept for this issue, newest first. A sample, not every event. */
  recentEvents: Schema.Array(EventRef),
})
export type IssueDetail = typeof IssueDetail.Type

export const SymbolicatedFrame = Schema.Struct({
  exception: Schema.Number,
  frame: Schema.Number,
  filename: Schema.String,
  line: Schema.Number,
  column: Schema.Number,
  function: Schema.NullOr(Schema.String),
})
export type SymbolicatedFrame = typeof SymbolicatedFrame.Type

export const IncidentBundle = Schema.Struct({
  incident: IncidentDetail,
  timings: Schema.Struct({
    timeToAcknowledgeMs: Schema.NullOr(Schema.Number),
    timeToResolveMs: Schema.NullOr(Schema.Number),
  }),
  from: Schema.Number,
  to: Schema.Number,
  stacks: Schema.Array(Schema.Struct({
    issueId: Schema.String,
    projectId: Schema.Number,
    eventId: Schema.String,
    release: Schema.NullOr(Schema.String),
    timestamp: Schema.Number,
    frames: Schema.Array(Schema.Struct({
      filename: Schema.NullOr(Schema.String),
      function: Schema.NullOr(Schema.String),
      line: Schema.NullOr(Schema.Number),
      column: Schema.NullOr(Schema.Number),
      instructionAddress: Schema.NullOr(Schema.String),
    })),
    originalFrames: Schema.Array(SymbolicatedFrame),
  })),
  workerHours: Schema.Array(WorkerHour),
})
export type IncidentBundle = typeof IncidentBundle.Type
export const IncidentReview = Schema.Struct({ markdown: Schema.String })
export type IncidentReview = typeof IncidentReview.Type

export const SourceMapFile = Schema.Struct({
  projectId: Schema.Number,
  environment: Schema.String,
  release: Schema.String,
  path: Schema.String,
  debugId: Schema.NullOr(Schema.String),
  bytes: Schema.Number,
  uploadedAt: Schema.Number,
})
export type SourceMapFile = typeof SourceMapFile.Type

export const EventDetail = Schema.Struct({
  ...eventRefFields,
  projectId: Schema.Number,
  issueId: Schema.String,
  receivedAt: Schema.Number,
  /** The event as the SDK sent it, after scrubbing and trimming. */
  event: Schema.Record(Schema.String, Schema.Unknown),
  symbolicatedFrames: Schema.optional(Schema.Array(SymbolicatedFrame)),
})
export type EventDetail = typeof EventDetail.Type

export const UsageRow = Schema.Struct({
  projectId: Schema.Number,
  /** Start of the UTC day. */
  day: Schema.Number,
  category: Schema.String,
  outcome: Schema.String,
  quantity: Schema.Number,
})
export type UsageRow = typeof UsageRow.Type

/** The body of every failed call. */
export const ApiErrorBody = Schema.Struct({
  error: Schema.String,
  hint: Schema.optional(Schema.String),
})
