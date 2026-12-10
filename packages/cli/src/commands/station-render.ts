/** How station data is printed. Pure functions, so they are unit-testable. */

import type { StationApi } from "@kvwn/core"
import { relativeTime, renderTable, truncate } from "../output.ts"

const iso = (ms: number): string => new Date(ms).toISOString()
const ago = (ms: number, now: Date): string => relativeTime(iso(ms), now)
const utcClock = (ms: number): string => iso(ms).slice(11, 16)

export const renderProjects = (projects: ReadonlyArray<StationApi.ProjectSummary>): string => {
  if (projects.length === 0) {
    return "no projects yet\n  create one: kvwn projects create <slug>"
  }
  return renderTable(
    ["ID", "PROJECT", "TODAY", "REFUSED", "STATE", "DSN"],
    projects.map((p) => [
      p.id,
      p.slug,
      p.today.accepted,
      p.today.rateLimited + p.today.overQuota,
      p.pausedUntil === null ? "ok" : `paused until ${utcClock(p.pausedUntil)} UTC`,
      p.keys.find((k) => k.active)?.dsn ?? "(no active key)",
    ]),
  )
}

/** What to do with a new project's DSN. Shown once, after `projects create`. */
export const renderCreatedProject = (project: StationApi.ProjectSummary): string => {
  const dsn = project.keys[0]?.dsn ?? "(no key)"
  return [
    `created ${project.slug} (project ${project.id})`,
    "",
    `  DSN  ${dsn}`,
    "",
    "Set that as the app's SENTRY_DSN. Nothing else about its Sentry set-up changes.",
    `It may send ${project.limits.eventsPerMinute} errors a minute and ${project.limits.eventsPerDay} a day; one repeated error, ${project.limits.issueEventsPerMinute} a minute.`,
  ].join("\n")
}

export const renderIssues = (page: StationApi.IssuePage, now = new Date()): string => {
  if (page.issues.length === 0) return "no issues match"
  const table = renderTable(
    ["STATE", "EVENTS", "LAST SEEN", "PROJECT", "ID", "TITLE"],
    page.issues.map((i) => [
      i.state,
      i.events,
      ago(i.lastSeen, now),
      i.project,
      i.id.slice(0, 8),
      truncate(i.title, 90),
    ]),
  )
  return page.next ? `${table}\n\nmore: --before ${page.next}` : table
}

const SPARK = "▁▂▃▄▅▆▇█"

/** One character per hour for the last `hours`, scaled to the busiest hour. */
export const sparkline = (
  hourly: ReadonlyArray<{ readonly hour: number; readonly events: number }>,
  now: Date,
  hours = 48,
): string => {
  const HOUR = 3_600_000
  const end = Math.floor(now.getTime() / HOUR) * HOUR
  const byHour = new Map(hourly.map((h) => [h.hour, h.events]))
  const counts = Array.from(
    { length: hours },
    (_, i) => byHour.get(end - (hours - 1 - i) * HOUR) ?? 0,
  )
  const max = Math.max(...counts)
  if (max === 0) return ""
  return counts
    .map((n) =>
      n === 0 ? " " : SPARK[Math.min(SPARK.length - 1, Math.ceil((n / max) * SPARK.length) - 1)],
    )
    .join("")
}

export const renderIssue = (issue: StationApi.IssueDetail, now = new Date()): string => {
  const caught =
    issue.handled === null ? "" : issue.handled ? "  handled" : "  CRASH (never caught)"
  const release = (r: string | null) => (r ? ` in ${r}` : "")
  const lines = [
    issue.title,
    `${issue.project}/${issue.id}  ${issue.state}  ${issue.level}${caught}`,
    "",
    `events  ${issue.events}`,
    `first   ${ago(issue.firstSeen, now)}${release(issue.firstRelease)}`,
    `last    ${ago(issue.lastSeen, now)}${release(issue.lastRelease)}`,
  ]
  if (issue.culprit) lines.push(`where   ${issue.culprit}`)
  if (issue.regressions > 0) {
    lines.push(
      `came back ${issue.regressions} time${issue.regressions === 1 ? "" : "s"} after being resolved`,
    )
  }
  const spark = sparkline(issue.hourly, now)
  if (spark) lines.push("", `last 48h  ${spark}`)
  if (issue.environments && issue.environments.length > 0) {
    lines.push(
      "",
      renderTable(
        ["ENVIRONMENT", "EVENTS", "FIRST SEEN", "LAST SEEN"],
        issue.environments.map((e) => [
          e.environment,
          e.events,
          ago(e.firstSeen, now),
          ago(e.lastSeen, now),
        ]),
      ),
    )
  }
  const tags = Object.entries(issue.tags)
  if (tags.length > 0) {
    lines.push("")
    for (const [key, values] of tags) {
      lines.push(`${key.padEnd(12)}${values.map((v) => `${v.value} (${v.events})`).join(", ")}`)
    }
  }
  if (issue.recentEvents.length > 0) {
    lines.push("", "stored events (a sample; newest first)")
    for (const e of issue.recentEvents.slice(0, 8)) {
      lines.push(`  ${e.eventId.slice(0, 12)}  ${ago(e.timestamp, now)}${release(e.release)}`)
    }
    lines.push(
      "",
      `read one: kvwn events show ${issue.project} ${issue.recentEvents[0]!.eventId.slice(0, 12)}`,
    )
  }
  return lines.join("\n")
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v)
const text = (v: unknown): string | undefined =>
  typeof v === "string" && v !== "" ? v : typeof v === "number" ? String(v) : undefined

/** The frames of one exception, the place it was thrown first. Sentry sends them oldest first. */
const frameLines = (
  stacktrace: unknown,
  mapped: ReadonlyArray<StationApi.SymbolicatedFrame>,
): string[] => {
  const frames = isRecord(stacktrace) && Array.isArray(stacktrace.frames) ? stacktrace.frames : []
  const out: string[] = []
  for (let i = frames.length - 1; i >= 0 && out.length < 30; i--) {
    const f = frames[i]
    if (!isRecord(f)) continue
    const original = mapped.find((frame) => frame.frame === i)
    const where = original?.filename ??
      text(f.filename) ?? text(f.abs_path) ?? text(f.module) ?? text(f.package) ?? "?"
    const position = original
      ? `:${original.line}:${original.column}`
      : text(f.lineno)
      ? `:${text(f.lineno)}${text(f.colno) ? `:${text(f.colno)}` : ""}`
      : ""
    const address =
      !text(f.lineno) && text(f.instruction_addr) ? ` ${text(f.instruction_addr)}` : ""
    const fn = original?.function ?? text(f.function)
    // The app's own frames are marked, so they stand out from dependencies and the runtime.
    out.push(
      `  ${f.in_app === true ? ">" : " "} ${fn && fn !== "?" ? `${fn} ` : ""}(${where}${position}${address})`,
    )
  }
  return out
}

export const renderEvent = (detail: StationApi.EventDetail, now = new Date()): string => {
  const event = detail.event
  const lines = [
    detail.title,
    `event ${detail.eventId}  ${ago(detail.timestamp, now)} (${iso(detail.timestamp)})`,
    `issue ${detail.issueId}  ${detail.level}${detail.release ? `  ${detail.release}` : ""}${detail.environment ? `  ${detail.environment}` : ""}`,
  ]
  const values =
    isRecord(event.exception) && Array.isArray(event.exception.values) ? event.exception.values : []
  // Sentry orders a chain cause-first; print the error that was thrown first.
  for (let i = values.length - 1; i >= 0; i--) {
    const value = values[i]
    if (!isRecord(value)) continue
    const type = text(value.type)
    lines.push(
      "",
      `${i === values.length - 1 ? "" : "caused by "}${type ? `${type}: ` : ""}${text(value.value) ?? ""}`,
    )
    lines.push(...frameLines(value.stacktrace, detail.symbolicatedFrames?.filter((frame) => frame.exception === i) ?? []))
  }
  const contexts = isRecord(event.contexts) ? event.contexts : {}
  const named = (key: string) => {
    const c = contexts[key]
    if (!isRecord(c)) return undefined
    return [text(c.name) ?? text(c.model), text(c.version)].filter(Boolean).join(" ") || undefined
  }
  const facts = [
    ["os", named("os")],
    ["device", named("device")],
    ["runtime", named("runtime")],
    ["user", isRecord(event.user) ? text(event.user.id) : undefined],
    [
      "sdk",
      isRecord(event.sdk)
        ? [text(event.sdk.name), text(event.sdk.version)].filter(Boolean).join(" ")
        : undefined,
    ],
  ].filter((f): f is [string, string] => typeof f[1] === "string" && f[1] !== "")
  if (facts.length > 0) {
    lines.push("")
    for (const [key, value] of facts) lines.push(`${key.padEnd(8)}${value}`)
  }
  const crumbs = Array.isArray(event.breadcrumbs) ? event.breadcrumbs : []
  if (crumbs.length > 0) {
    lines.push("", `before it happened (last ${Math.min(10, crumbs.length)} of ${crumbs.length})`)
    for (const crumb of crumbs.slice(-10)) {
      if (!isRecord(crumb)) continue
      const data = isRecord(crumb.data) ? ` ${truncate(JSON.stringify(crumb.data), 120)}` : ""
      lines.push(
        `  ${(text(crumb.category) ?? "-").padEnd(12)}${text(crumb.message) ?? ""}${data}`.trimEnd(),
      )
    }
  }
  return lines.join("\n")
}

export const renderUsage = (
  rows: ReadonlyArray<StationApi.UsageRow>,
  projects: ReadonlyArray<StationApi.ProjectSummary>,
): string => {
  if (rows.length === 0) return "nothing has arrived in this window"
  const slug = new Map(projects.map((p) => [p.id, p.slug]))
  return renderTable(
    ["DAY", "PROJECT", "KIND", "OUTCOME", "COUNT"],
    rows.map((r) => [
      iso(r.day).slice(0, 10),
      slug.get(r.projectId) ?? r.projectId,
      r.category,
      r.outcome,
      r.quantity,
    ]),
  )
}
