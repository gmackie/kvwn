/**
 * The shapes the station's API answers with. `packages/core` mirrors these as schemas for the
 * CLI and the web UI; this file is the Worker's side of that contract.
 */

import type { ProjectLimits } from "./limits.ts"

export type Scope = "read" | "write" | "upload" | "admin"

/** How an issue reads to a person: the stored status, refined by its history. */
export type IssueState = "new" | "ongoing" | "regressed" | "resolved" | "ignored"

export interface ApiError {
  readonly error: string
  readonly hint?: string
}

export interface ProjectKey {
  readonly publicKey: string
  readonly environment: string
  readonly label: string
  readonly active: boolean
  /** What an app sets as its Sentry DSN to report here. */
  readonly dsn: string
}

export type TelemetryDestination = "unknown" | "kvwn" | "sentry"
export type TelemetryReportState = "awaiting" | "observed" | "before_cutover" | "cutover_hour"

export interface ServiceEnvironment {
  readonly environment: string
  readonly activeKeys: number
  readonly eventsPerDay: number
  readonly acceptedToday: number
  readonly lastReportHour: number | null
  readonly reportState: TelemetryReportState
  readonly destination: TelemetryDestination
  readonly configuredAt: number | null
  readonly pausedUntil: number | null
}

export interface AppSummary {
  readonly slug: string
  readonly name: string
  readonly environments: ReadonlyArray<string>
  readonly services: ReadonlyArray<{
    readonly id: number
    readonly slug: string
    readonly name: string
    readonly platform: string | null
    readonly environments: ReadonlyArray<ServiceEnvironment>
  }>
}

export interface Monitor {
  readonly id: number
  readonly app: string
  readonly environment: string
  readonly slug: string
  readonly url: string
  readonly enabled: boolean
  readonly status: "unknown" | "up" | "down"
  readonly consecutiveFailures: number
  readonly lastCheckedAt: number | null
  readonly lastStatusCode: number | null
  readonly lastLatencyMs: number | null
}

export interface MonitorDetail extends Monitor {
  readonly hourly: ReadonlyArray<{
    readonly hour: number
    readonly checks: number
    readonly passed: number
    readonly averageLatencyMs: number
  }>
  readonly outages: ReadonlyArray<{
    readonly startedAt: number
    readonly recoveredAt: number | null
  }>
}

export interface JobMonitor {
  readonly id: number
  readonly app: string
  readonly environment: string
  readonly slug: string
  readonly enabled: boolean
  readonly state: "waiting" | "running" | "ok" | "error" | "missed" | "timed_out"
  readonly intervalMinutes: number
  readonly graceMinutes: number
  readonly runtimeMinutes: number
  readonly deadlineAt: number
  readonly lastCheckInAt: number | null
}

export interface JobRun {
  readonly runId: string
  readonly status: "running" | "ok" | "error"
  readonly startedAt: number
  readonly finishedAt: number | null
}

export interface Incident {
  readonly id: number
  readonly app: string
  readonly environment: string
  readonly severity: number
  readonly state: "open" | "acknowledged" | "resolved"
  readonly title: string
  readonly owner: string | null
  readonly openedAt: number
  readonly updatedAt: number
  readonly resolvedAt: number | null
}

export interface IncidentTimelineEntry {
  readonly kind: string
  readonly actor: string
  readonly detail: string
  readonly occurredAt: number
}

export interface Runbook {
  readonly app: string
  readonly environment: string
  readonly instructions: string
  readonly updatedBy: string
  readonly updatedAt: number
}

export interface Objective {
  readonly app: string
  readonly environment: string
  readonly subject: string
  readonly kind: "uptime" | "crash-free" | "worker"
  readonly target: number
  readonly good: number
  readonly total: number
  readonly newest: number | null
  readonly rate: number | null
  readonly remainingBudget: number | null
  readonly state: "insufficient" | "meeting" | "below"
}

export interface WorkerMetricsBinding {
  readonly script: string
  readonly project: string
  readonly app: string
  readonly environment: string
}

export interface WorkerMetrics extends WorkerMetricsBinding {
  readonly hour: number
  readonly requests: number
  readonly errors: number
  readonly cpuTotalUs: number | null
  readonly cpuP50Us: number | null
  readonly cpuP99Us: number | null
  readonly wallP95Us: number | null
}

export type ResourceMetricKind = "queue" | "d1"

export interface EnvironmentPolicy {
  readonly app: string
  readonly environment: string
  readonly alertsEnabled: boolean
  readonly rawRetentionDays: number
}

export interface ResourceMetricsBinding {
  readonly kind: ResourceMetricKind
  readonly id: string
  readonly name: string
  readonly project: string
  readonly app: string
  readonly environment: string
}

export interface ResourceMetricsSample extends ResourceMetricsBinding {
  readonly period: "hour" | "day"
  readonly start: number
  readonly values: Readonly<Record<string, number | null>>
}

export interface Insight {
  readonly id: string
  readonly app: string
  readonly environment: string
  readonly kind: "coverage" | "quota" | "objective" | "reliability" | "performance"
  readonly subject: string
  readonly title: string
  readonly evidence: string
  readonly openedAt: number
  readonly lastSeenAt: number
  readonly closedAt: number | null
}

export interface ProjectSummary {
  readonly id: number
  readonly slug: string
  readonly name: string
  readonly platform: string | null
  readonly createdAt: number
  readonly limits: ProjectLimits
  readonly dropTransactions: boolean
  /** Set while the project is over its daily cap; errors are refused until then. */
  readonly pausedUntil: number | null
  readonly keys: ReadonlyArray<ProjectKey>
  /** Error events so far today (UTC). */
  readonly today: {
    readonly accepted: number
    readonly rateLimited: number
    readonly overQuota: number
  }
}

export interface IssueSummary {
  readonly projectId: number
  readonly project: string
  readonly id: string
  readonly state: IssueState
  readonly title: string
  readonly culprit: string | null
  readonly level: string
  readonly platform: string
  /** False when the error was never caught: a crash. Null when the SDK did not say. */
  readonly handled: boolean | null
  readonly events: number
  readonly firstSeen: number
  readonly lastSeen: number
  readonly firstRelease: string | null
  readonly lastRelease: string | null
  readonly regressions: number
}

export interface IssuePage {
  readonly issues: ReadonlyArray<IssueSummary>
  /** Pass as `before` to get the next page. Absent on the last page. */
  readonly next?: string
}

export interface EventRef {
  readonly eventId: string
  readonly timestamp: number
  readonly level: string
  readonly release: string | null
  readonly environment: string | null
  readonly title: string
}

export interface IssueDetail extends IssueSummary {
  readonly type: string
  readonly value: string
  readonly resolvedAt: number | null
  readonly regressedAt: number | null
  readonly environments: ReadonlyArray<{
    readonly environment: string
    readonly firstSeen: number
    readonly lastSeen: number
    readonly events: number
  }>
  /** Events per hour, oldest first, for the hours that had any. */
  readonly hourly: ReadonlyArray<{ readonly hour: number; readonly events: number }>
  readonly tags: Readonly<
    Record<string, ReadonlyArray<{ readonly value: string; readonly events: number }>>
  >
  /** The raw events kept for this issue, newest first. A sample, not every event. */
  readonly recentEvents: ReadonlyArray<EventRef>
}

export interface EventDetail extends EventRef {
  readonly projectId: number
  readonly issueId: string
  readonly receivedAt: number
  /** The event as the SDK sent it, after scrubbing and trimming. */
  readonly event: Record<string, unknown>
  readonly symbolicatedFrames?: ReadonlyArray<SymbolicatedFrame>
}

export interface SymbolicatedFrame {
  readonly exception: number
  readonly frame: number
  readonly filename: string
  readonly line: number
  readonly column: number
  readonly function: string | null
}

export interface SourceMapFile {
  readonly projectId: number
  readonly environment: string
  readonly release: string
  readonly path: string
  readonly debugId: string | null
  readonly bytes: number
  readonly uploadedAt: number
}

export interface UsageRow {
  readonly projectId: number
  /** Start of the UTC day. */
  readonly day: number
  readonly category: string
  readonly outcome: string
  readonly quantity: number
}

export interface ReleaseChange {
  readonly id: number
  readonly projectId: number
  readonly project?: string
  readonly environment: string
  readonly release: string
  readonly kind: "deploy" | "rollback" | "build" | "ota" | "store" | "migration"
  readonly source: string
  readonly externalId: string
  readonly occurredAt: number
}

export interface ReleaseHealth {
  readonly projectId: number
  readonly project: string
  readonly environment: string
  readonly release: string
  readonly lastSessionHour: number | null
  readonly lastChangedAt: number | null
  readonly started: number
  readonly exited: number
  readonly errored: number
  readonly crashed: number
  readonly abnormal: number
  readonly crashFreeRate: number | null
  readonly adoption: number | null
}

export interface TokenInfo {
  /** The first 12 characters of the token's hash: enough to name it, useless to forge it. */
  readonly id: string
  readonly name: string
  readonly scope: Scope
  readonly createdAt: number
  readonly lastUsedAt: number | null
  readonly revokedAt: number | null
}
