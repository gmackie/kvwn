import { eventDetail, HttpError, incidentBundle, listIssues, readIssue, usage } from "./api.ts"
import type { AppSummary, Insight } from "./api-types.ts"
import { readApps } from "./catalogue.ts"
import type { Env, WaitUntil } from "./env.ts"
import { readEnvironmentPolicy } from "./environment-policy.ts"
import { draftIncidentReview, listIncidents, readIncident } from "./incidents.ts"
import { listInsights, objectives } from "./insights.ts"
import { listJobs, readJob } from "./jobs.ts"
import { listMonitors, readMonitor } from "./monitoring.ts"
import { listChanges, listReleases } from "./releases.ts"
import { listResourceMetrics } from "./resource-metrics.ts"
import { listWorkerMetrics } from "./worker-metrics.ts"

const escape = (value: unknown) =>
  String(value).replace(
    /[&<>"']/g,
    (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]!,
  )
const date = (value: number | null) =>
  value === null ? "—" : new Date(value).toISOString().slice(0, 16).replace("T", " ")
const link = (href: string, label: string) => `<a href="${escape(href)}">${escape(label)}</a>`
const table = (heads: string[], rows: string[][]) =>
  `<div class="scroll"><table><thead><tr>${heads.map((h) => `<th scope="col">${escape(h)}</th>`).join("")}</tr></thead>
  <tbody>${rows.map((row) => `<tr>${row.map((cell) => `<td>${cell}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`
const status = (label: string, state: "ok" | "warning" | "bad" | "muted" = "muted") =>
  `<span class="status ${state}">${escape(label)}</span>`

function page(title: string, body: string, code = 200): Response {
  return new Response(
    `<!doctype html><html lang="en"><meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>${escape(title)} · KVWN</title>
  <style>
  :root{color-scheme:dark;--bg:#0b151a;--surface:#131f25;--ink:#ecf4f3;--muted:#a5b9bd;--line:#2b3e45;--accent:#8bdfcd}
  *{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.5 system-ui,sans-serif}
  header{border-bottom:1px solid var(--line);background:var(--surface);padding:1rem max(5vw,1rem);font-weight:750;letter-spacing:.06em}
  main{width:min(90vw,72rem);margin:2.4rem auto 4rem}h1,h2{line-height:1.15}h1{font-size:clamp(2rem,6vw,3rem);margin:.2em 0 .8em}
  h2{font-size:1.12rem;margin:2rem 0 .7rem}a{color:var(--accent);text-underline-offset:.22em}a:focus-visible,button:focus-visible{outline:2px solid var(--accent)}
  nav{display:flex;gap:.6rem;flex-wrap:wrap}nav a,nav b{padding:.28rem .65rem;border:1px solid var(--line);border-radius:.25rem}
  .scroll{overflow:auto;border:1px solid var(--line);border-radius:.45rem;background:var(--surface)}
  table{border-collapse:collapse;width:100%;min-width:38rem}th,td{text-align:left;padding:.68rem .8rem;border-bottom:1px solid var(--line)}
  th{color:var(--muted);font-size:.8rem;letter-spacing:.04em}tbody tr:last-child td{border-bottom:0}
  .status{font-weight:600;color:var(--muted)}.ok{color:#8be0b2}.warning{color:#ffd68a}.bad{color:#ff9b9c}
  pre{white-space:pre-wrap;overflow-wrap:anywhere;background:var(--surface);padding:1rem}
  </style><header><nav aria-label="Station">${link("/app", "KVWN")}${link("/app/platform/metrics", "Platform")}${link("/app/incidents/active", "Incidents")}${link("/app/insights/active", "Insights")}${link("/app/usage/summary", "Usage")}</nav></header>
  <main><h1>${escape(title)}</h1>${body}</main></html>`,
    {
      status: code,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "content-security-policy":
          "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
        "x-content-type-options": "nosniff",
      },
    },
  )
}

async function fleet(env: Env, now: number): Promise<Response> {
  const [apps, monitors, incidents, budgets] = await Promise.all([
    readApps(env.DB, now), listMonitors(env.DB, null), listIncidents(env.DB, null, null, false),
    objectives(env.DB, now, null, null),
  ])
  const active = new Map(incidents.map((incident) => [`${incident.app}/${incident.environment}`, incident]))
  const environments = [...new Set(apps.flatMap((app) => app.environments))].sort()
  return page(
    "Apps",
    apps.length === 0
      ? "<p>No apps registered.</p>"
      : table(
          ["App", ...environments, "Services"],
          apps.map((app) => {
            return [
              link(`/app/${app.slug}`, app.name),
              ...environments.map((environment) => {
                if (!app.environments.includes(environment)) return "—"
                const incident = active.get(`${app.slug}/${environment}`)
                if (incident)
                  return link(`/app/incidents/${incident.id}`, `SEV${incident.severity} · ${incident.title}`)
                const cells = app.services.flatMap((service) =>
                  service.environments.filter((e) => e.environment === environment),
                )
                const checks = monitors.filter(
                  (m) => m.enabled && m.app === app.slug && m.environment === environment,
                )
                const down = checks.filter((m) => m.status === "down").length
                const states = budgets.filter((item) => item.app === app.slug && item.environment === environment)
                let label = status("Awaiting telemetry")
                if (down) label = status(`${down} down`, "bad")
                else if (cells.some((e) => e.pausedUntil !== null)) label = status("Quota paused", "bad")
                else if (states.some((item) => item.state === "below"))
                  label = status("Below objective", "warning")
                else if (states.length && states.every((item) => item.state === "meeting"))
                  label = status("Meeting objectives", "ok")
                else if (cells.some((e) => e.reportState === "observed"))
                  label = status("Reporting", "ok")
                else if (checks.some((m) => m.status === "up")) label = status("Uptime checks up", "ok")
                return `<a href="/app/${escape(app.slug)}?environment=${escape(environment)}">${label}</a>`
              }),
              escape(app.services.length),
            ]
          }),
        ),
  )
}

function workerTable(
  metrics: Awaited<ReturnType<typeof listWorkerMetrics>>,
  insights: readonly Insight[],
) {
  if (!metrics.bindings.length) return ""
  const newest = new Map(metrics.hourly.toReversed().map((row) => [row.script, row]))
  const baselines = new Map<string, Insight[]>()
  for (const finding of insights) {
    if (!finding.id.startsWith("baseline.worker-")) continue
    const workerFindings = baselines.get(finding.subject)
    if (workerFindings) workerFindings.push(finding)
    else baselines.set(finding.subject, [finding])
  }
  const ms = (us: number | null | undefined) => us == null ? "—" : `${(us / 1000).toFixed(1)} ms`
  return "<h2>Workers · latest complete hour</h2>" + table(
    ["Worker", "App environment", "Hour (UTC)", "Invocations", "Errors", "Wall time p95", "CPU p99", "Baseline"],
    metrics.bindings.map(({ script, app, environment }) => {
      const row = newest.get(script)
      return [
        escape(script), link(`/app/${app}?environment=${environment}`, `${app}/${environment}`),
        escape(row ? date(row.hour) : "Awaiting analytics"),
        escape(row?.requests ?? "—"), escape(row?.errors ?? "—"), escape(ms(row?.wallP95Us)),
        escape(ms(row?.cpuP99Us)),
        baselines.get(script)?.map((finding) => status(finding.title, "warning")).join("<br>") ?? "—",
      ]
    }),
  )
}

function resourceTables(metrics: Awaited<ReturnType<typeof listResourceMetrics>>) {
  const latest = new Map(metrics.samples.map((row) => [`${row.kind}/${row.id}`, row]))
  const format = new Intl.NumberFormat("en", { maximumFractionDigits: 2 })
  const queues = metrics.bindings.filter(({ kind }) => kind === "queue")
  const databases = metrics.bindings.filter(({ kind }) => kind === "d1")
  const rowFor = (binding: typeof metrics.bindings[number], fields: string[]) => {
    const { kind, id, name, app, environment } = binding
    const sample = latest.get(`${kind}/${id}`)
    return [
      escape(name), link(`/app/${app}?environment=${environment}`, `${app}/${environment}`),
      escape(sample ? date(sample.start).slice(0, kind === "d1" ? 10 : 16) : "Awaiting analytics"),
      ...fields.map((field) => {
        const value = sample?.values[field]
        return value == null ? "—" : escape(format.format(value))
      }),
    ]
  }
  return (queues.length ? "<h2>Queues · latest complete hour</h2>" + table(
    ["Queue", "App environment", "Hour (UTC)", "Writes", "Reads", "Dead letters", "Mean backlog", "Mean lag (ms)"],
    queues.map((binding) => rowFor(binding, ["writes", "reads", "deadLetters", "backlog", "lagMs"])),
  ) : "") + (databases.length ? "<h2>D1 · latest UTC day</h2>" + table(
    ["Database", "App environment", "Day (UTC)", "Rows read", "Rows written", "Query p90 (ms)", "Peak bytes"],
    databases.map((binding) => rowFor(binding, ["rowsRead", "rowsWritten", "queryP90Ms", "sizeBytes"])),
  ) : "")
}

async function platformPage(env: Env, now: number): Promise<Response> {
  const [workers, resources, insights] = await Promise.all([
    listWorkerMetrics(env.DB, now, null, null, 7, 500, true),
    listResourceMetrics(env.DB, { app: null, environment: null }, now, 7, 500, true),
    listInsights(env.DB, null, null, false),
  ])
  return page("Cloudflare platform", workerTable(workers, insights) + resourceTables(resources) ||
    "<p>No Cloudflare resources have been mapped to apps.</p>")
}

async function appPage(
  env: Env,
  app: AppSummary,
  search: URLSearchParams,
  now: number,
): Promise<Response> {
  const environment = search.get("environment") ?? "production"
  if (!app.environments.includes(environment)) return page("Environment unavailable", "", 404)
  const query = new URLSearchParams({ app: app.slug, environment, limit: "25" })
  const before = search.get("before")
  if (before) query.set("before", before)
  const filter = { app: app.slug, environment, days: 30, limit: 10 }
  const [issues, checks, jobs, releases, changes, incidents, budgets, metrics, resources, insights, policy] = await Promise.all([
    listIssues(env, query, now),
    listMonitors(env.DB, app.slug),
    listJobs(env.DB, app.slug, environment),
    listReleases(env.DB, filter, now),
    listChanges(env.DB, filter, now),
    listIncidents(env.DB, app.slug, environment, false),
    objectives(env.DB, now, app.slug, environment),
    listWorkerMetrics(env.DB, now, app.slug, environment, 7, 500, true),
    listResourceMetrics(env.DB, { app: app.slug, environment }, now, 7, 500, true),
    listInsights(env.DB, app.slug, environment, false),
    readEnvironmentPolicy(env.DB, app.slug, environment),
  ])
  const controls = `<nav aria-label="Environment">${app.environments
    .map((e) =>
      e === environment
        ? `<b aria-current="page">${escape(e)}</b>`
        : link(`/app/${app.slug}?environment=${e}`, e),
    )
    .join("")}</nav>`
  const services = app.services.map((service) => {
    const cell = service.environments.find((e) => e.environment === environment)
    return [
      escape(service.name),
      escape(service.platform ?? "—"),
      escape(cell?.destination ?? "unknown"),
      cell?.pausedUntil
        ? status("Quota paused", "bad")
        : cell?.reportState === "before_cutover"
          ? status(`Before cutover · ${date(cell.lastReportHour)}`, "warning")
          : cell?.reportState === "cutover_hour"
            ? status(`Cutover hour · ${date(cell.lastReportHour)}`, "warning")
            : cell?.lastReportHour != null
              ? status(date(cell.lastReportHour), "ok")
              : status("Awaiting telemetry"),
      escape(cell?.acceptedToday ?? 0),
    ]
  })
  const checkRows = checks
    .filter((c) => c.environment === environment)
    .map((c) => [
      link(`/app/checks/${c.id}`, c.slug),
      status(
        c.enabled ? c.status : "disabled",
        c.enabled && c.status === "up" ? "ok" : c.enabled && c.status === "down" ? "bad" : "muted",
      ),
      escape(c.lastStatusCode ?? "—"),
      escape(c.lastLatencyMs === null ? "—" : `${c.lastLatencyMs} ms`),
      escape(date(c.lastCheckedAt)),
    ])
  const issueRows = issues.issues.map((issue) => [
    link(`/app/issues/${issue.projectId}/${issue.id}`, issue.title),
    escape(issue.project),
    escape(issue.events),
    escape(date(issue.lastSeen)),
  ])
  const percent = (value: number | null) => value === null ? "—" : `${(value * 100).toFixed(2)}%`
  const releaseRows = releases.map((release) => [
    escape(release.project),
    escape(release.release),
    escape(release.started),
    escape(percent(release.crashFreeRate)),
    escape(percent(release.adoption)),
  ])
  const changeRows = changes.map((change) => [
    escape(date(change.occurredAt)),
    escape(change.project ?? change.projectId),
    escape(change.kind),
    escape(change.release),
    escape(change.source),
  ])
  return page(
    app.name,
    controls +
      (policy ? `<p>Alert email ${policy.alertsEnabled ? "enabled" : "disabled"} · Raw events ${policy.rawRetentionDays ?
        `kept for ${policy.rawRetentionDays} days` : "disabled"}</p>` : "") +
      (incidents.length
        ? `<h2>Open incidents</h2><p>${incidents.map((incident) =>
            link(`/app/incidents/${incident.id}`, `SEV${incident.severity} · ${incident.title}`)).join(" ")}</p>`
        : "") +
      workerTable(metrics, insights) + resourceTables(resources) +
      (insights.length ? "<h2>Open insights</h2>" + table(["Finding", "Subject", "Evidence"], insights.map((finding) => [
        escape(finding.title), escape(finding.subject), escape(finding.evidence),
      ])) : "") +
      (budgets.length
        ? "<h2>Objectives · last 30 days</h2>" + table(
            ["Signal", "Service or check", "Target", "Observed", "Budget left"],
            budgets.map((objective) => [
              escape(objective.kind), escape(objective.subject), escape(percent(objective.target)),
              escape(objective.rate === null ? "Insufficient data" : percent(objective.rate)),
              escape(percent(objective.remainingBudget)),
            ]),
          )
        : "") +
      "<h2>Services</h2>" +
      table(["Service", "Platform", "Destination", "Last report (UTC)", "Errors today"], services) +
      "<h2>Open issues</h2>" +
      (issueRows.length
        ? table(["Issue", "Service", "Events", "Last seen (UTC)"], issueRows)
        : "<p>No open issues.</p>") +
      (issues.next
        ? `<p>${link(
            `/app/${app.slug}?${new URLSearchParams({ environment, before: issues.next })}`,
            "Older issues",
          )}</p>`
        : "") +
      "<h2>Uptime</h2>" +
      (checkRows.length
        ? table(["Check", "State", "HTTP", "Latency", "Checked (UTC)"], checkRows)
        : "<p>No checks configured.</p>") +
      "<h2>Scheduled jobs</h2>" +
      (jobs.length
        ? table(
            ["Job", "State", "Last check-in (UTC)", "Deadline (UTC)"],
            jobs.map((job) => [
              link(`/app/jobs/${job.id}`, job.slug),
              escape(job.enabled ? job.state : "disabled"),
              escape(date(job.lastCheckInAt)),
              escape(date(job.deadlineAt)),
            ]),
          )
        : "<p>No jobs configured.</p>") +
      "<h2>Release health · last 30 days</h2>" +
      (releaseRows.length
        ? table(["Service", "Release", "Sessions", "Crash-free", "Adoption"], releaseRows)
        : "<p>No releases or sessions recorded.</p>") +
      "<h2>Recent changes</h2>" +
      (changeRows.length
        ? table(["Time (UTC)", "Service", "Kind", "Release", "Source"], changeRows)
        : "<p>No changes recorded.</p>"),
  )
}

async function insightsPage(env: Env, mode: "active" | "history"): Promise<Response> {
  const insights = await listInsights(env.DB, null, null, mode === "history")
  return page(
    mode === "history" ? "Insights history" : "Open insights",
    `<p>${link(mode === "history" ? "/app/insights/active" : "/app/insights/history",
      mode === "history" ? "View open insights" : "View history")}</p>` +
    (insights.length ? table(["App", "Subject", "Finding", "Evidence", "State"], insights.map((row) => [
      link(`/app/${row.app}?environment=${row.environment}`, row.app),
      escape(row.subject), escape(row.title), escape(row.evidence),
      row.closedAt === null ? status("Open") : escape(`Closed ${date(row.closedAt)} UTC`),
    ])) : "<p>No insights found.</p>"),
  )
}

async function incidentPage(env: Env, id: string): Promise<Response> {
  if (id === "active" || id === "history") {
    const incidents = await listIncidents(env.DB, null, null, id === "history")
    return page(
      id === "active" ? "Open incidents" : "Incident history",
      `<p>${link(id === "active" ? "/app/incidents/history" : "/app/incidents/active",
        id === "active" ? "View history" : "View open incidents")}</p>` +
      (incidents.length ? table(
        ["Incident", "App", "Environment", "State", "Opened (UTC)"],
        incidents.map((incident) => [
          link(`/app/incidents/${incident.id}`, `SEV${incident.severity} · ${incident.title}`),
          escape(incident.app), escape(incident.environment), escape(incident.state),
          escape(date(incident.openedAt)),
        ]),
      ) : "<p>No incidents found.</p>"),
    )
  }
  const incident = /^\d+$/.test(id) ? await readIncident(env.DB, Number(id)) : null
  if (!incident) return page("Incident not found", "", 404)
  return page(
    incident.title,
    `<p>${link(`/app/${incident.app}?environment=${incident.environment}`, incident.app)}
    · ${escape(incident.environment)} · SEV${incident.severity} · ${escape(incident.state)}
    · ${escape(incident.owner ?? "Unassigned")}</p>
    <p>${link(`/app/incidents/${id}/bundle`, "Download evidence")}${incident.resolvedAt === null ? "" :
      ` · ${link(`/app/incidents/${id}/review`, "Download review draft")}`}</p>
    ${incident.runbook ? `<h2>Runbook</h2><pre>${escape(incident.runbook.instructions)}</pre>` : ""}
    ${incident.rollback
      ? `<h2>Rollback for candidate deployment</h2><p>${escape(incident.rollback.release)}</p><pre>${escape(incident.rollback.command)}</pre>`
      : ""}
    <h2>Timeline</h2>${table(["Time (UTC)", "Action", "Actor", "Details"],
      incident.timeline.map((entry) => [
        escape(date(entry.occurredAt)), escape(entry.kind), escape(entry.actor), escape(entry.detail),
      ]))}
    <h2>Related changes</h2>${
      incident.changes.length ? table(["Time (UTC)", "Service", "Kind", "Release", "Linked to alert"],
        incident.changes.map((change) => [
          escape(date(change.occurredAt)), escape(change.project), escape(change.kind), escape(change.release),
          change.linkedToAlert ? "Yes" : "—",
        ])) : "<p>No changes recorded.</p>"
    }
    <h2>Related issues</h2>${
      incident.issues.length ? table(["Issue", "Events", "Last seen (UTC)"],
        incident.issues.map((issue) => [
          link(`/app/issues/${issue.projectId}/${issue.id}`, issue.title),
          escape(issue.events), escape(date(issue.lastSeen)),
        ])) : "<p>No issues recorded in this window.</p>"
    }`,
  )
}

async function jobPage(env: Env, id: string): Promise<Response> {
  const job = /^\d+$/.test(id) ? await readJob(env.DB, Number(id)) : null
  if (!job) return page("Scheduled job unavailable", "", 404)
  return page(
    job.slug,
    `<p>${link(`/app/${job.app}?environment=${job.environment}`, job.app)} · ${escape(
      job.enabled ? job.state : "disabled",
    )}</p><h2>Run history</h2>${
      job.history.length
        ? table(["Run", "State", "Started (UTC)", "Finished (UTC)"], job.history.map((run) => [
            escape(run.runId), escape(run.status), escape(date(run.startedAt)), escape(date(run.finishedAt)),
          ]))
        : "<p>No runs recorded.</p>"
    }`,
  )
}

async function checkPage(env: Env, id: string): Promise<Response> {
  const check = /^\d+$/.test(id) ? await readMonitor(env.DB, Number(id)) : null
  if (!check) return page("Check not found", "", 404)
  return page(
    check.slug,
    `<p>${link(`/app/${check.app}?environment=${check.environment}`, check.app)} · ${escape(
      check.enabled ? check.status : "disabled",
    )} · ${escape(check.url)}</p>
    <h2>Hourly results</h2>${
      check.hourly.length
        ? table(
            ["Hour (UTC)", "Passed", "Runs", "Average latency"],
            check.hourly.map((row) => [
              escape(date(row.hour)),
              escape(row.passed),
              escape(row.checks),
              escape(`${row.averageLatencyMs} ms`),
            ]),
          )
        : "<p>No results yet.</p>"
    }
    <h2>Outages</h2>${
      check.outages.length
        ? table(
            ["Started (UTC)", "Recovered (UTC)"],
            check.outages.map((row) => [
              escape(date(row.startedAt)),
              escape(row.recoveredAt === null ? "Open" : date(row.recoveredAt)),
            ]),
          )
        : "<p>No recorded outages.</p>"
    }`,
  )
}

async function usagePage(env: Env, query: URLSearchParams, now: number): Promise<Response> {
  const [apps, rows] = await Promise.all([readApps(env.DB, now), usage(env, query, now)])
  const services = new Map(apps.flatMap((app) => app.services.map((service) => [service.id, service])))
  return page(
    "Ingest usage",
    rows.length
      ? table(
          ["Day (UTC)", "Service", "Signal", "Outcome", "Count"],
          rows.map((row) => [
            escape(date(row.day).slice(0, 10)),
            escape(services.get(row.projectId)?.name ?? row.projectId),
            escape(row.category),
            escape(row.outcome),
            escape(row.quantity),
          ]),
        )
      : "<p>No usage recorded for this period.</p>",
  )
}

export async function dashboard(request: Request, env: Env, ctx: WaitUntil): Promise<Response> {
  if (request.method !== "GET") return page("Method not allowed", "", 405)
  if (!env.DASHBOARD_AUD || ctx.access?.aud !== env.DASHBOARD_AUD) {
    return page("Cloudflare Access sign-in required", "", 401)
  }
  const identity = await ctx.access.getIdentity().catch(() => undefined)
  if (!identity?.email || identity.service_token_status)
    return page("Operator sign-in required", "", 403)
  const url = new URL(request.url)
  const [, resource, project, id, extra] = url.pathname.split("/").filter(Boolean)
  const now = Date.now()
  try {
    if (!resource) return await fleet(env, now)
    if (resource === "platform" && project === "metrics" && !id) return await platformPage(env, now)
    if (resource === "usage" && project === "summary" && !id)
      return await usagePage(env, url.searchParams, now)
    if (resource === "checks" && project && !id) return await checkPage(env, project)
    if (resource === "jobs" && project && !id) return await jobPage(env, project)
    if (resource === "incidents" && project && !id) return await incidentPage(env, project)
    if (resource === "incidents" && project && /^\d+$/.test(project) && !extra) {
      if (id === "bundle") return Response.json(await incidentBundle(env, Number(project), now), {
        headers: { "cache-control": "no-store", "content-disposition": `attachment; filename="incident-${project}.json"` },
      })
      if (id === "review") {
        const incident = await readIncident(env.DB, Number(project))
        if (!incident) return page("Incident not found", "", 404)
        return new Response(draftIncidentReview(incident), { headers: {
          "cache-control": "no-store",
          "content-type": "text/markdown; charset=utf-8",
          "content-disposition": `attachment; filename="incident-${project}-review.md"`,
          "x-content-type-options": "nosniff",
        } })
      }
    }
    if (resource === "insights" && (project === "active" || project === "history") && !id)
      return await insightsPage(env, project)
    if (extra || (project && !/^\d+$/.test(project))) return page("Page not found", "", 404)
    if (resource === "issues" && project && id) {
      const issue = await readIssue(env, Number(project), id, now)
      return page(
        issue.title,
        `<p>${escape(issue.project)} · ${escape(issue.state)}</p>
        <p>First release ${escape(issue.firstRelease ?? "—")} · Latest release ${escape(issue.lastRelease ?? "—")}</p>
        <h2>Environment sightings</h2>${table(
          ["Environment", "First seen (UTC)", "Last seen (UTC)", "Events"],
          issue.environments.map((e) => [
            escape(e.environment),
            escape(date(e.firstSeen)),
            escape(date(e.lastSeen)),
            escape(e.events),
          ]),
        )}
        <h2>Recent events</h2>${
          issue.recentEvents.length
            ? table(
                ["Event", "Environment", "Release"],
                issue.recentEvents.map((e) => [
                  link(`/app/events/${project}/${e.eventId}`, e.eventId),
                  escape(e.environment ?? "—"),
                  escape(e.release ?? "—"),
                ]),
              )
            : "<p>No raw events retained.</p>"
        }`,
      )
    }
    if (resource === "events" && project && id) {
      const event = await eventDetail(env, Number(project), id, now)
      return page(
        event.title,
        `<p>${escape(event.environment ?? "Unknown environment")} · ${escape(date(event.timestamp))} UTC</p>
        ${
          event.symbolicatedFrames?.length
            ? `<h2>Original stack frames</h2>${table(
                ["Function", "Location"],
                event.symbolicatedFrames.map((frame) => [
                  escape(frame.function ?? "—"),
                  escape(`${frame.filename}:${frame.line}:${frame.column}`),
                ]),
              )}`
            : ""
        }
        <h2>Event data</h2><pre>${escape(JSON.stringify(event.event, null, 2))}</pre>`,
      )
    }
    if (project) return page("Page not found", "", 404)
    const [app] = await readApps(env.DB, now, resource)
    return app
      ? await appPage(env, app, url.searchParams, now)
      : page("App not found", "", 404)
  } catch (error) {
    if (error instanceof HttpError) return page(error.message, "", error.status)
    return page("Dashboard data unavailable", "", 503)
  }
}
