import type { JobMonitor, JobRun } from "./api-types.ts"
import { isRecord } from "@kvwn/intake"
import type { SqlDatabase } from "./env.ts"
import { DAY_MS } from "./limits.ts"

const minute = 60_000
const jobColumns = `id, app_slug AS app, environment, slug, enabled, state, interval_minutes AS intervalMinutes,
  grace_minutes AS graceMinutes, runtime_minutes AS runtimeMinutes, deadline_at AS deadlineAt,
  last_check_in_at AS lastCheckInAt`
const runColumns = "run_id AS runId, status, started_at AS startedAt, finished_at AS finishedAt"
type JobRow = Omit<JobMonitor, "enabled"> & { enabled: number }
const jobOf = (row: JobRow) => ({ ...row, enabled: row.enabled === 1 })

export async function listJobs(db: SqlDatabase, app: string | null, environment: string | null) {
  const result = await db.prepare(`
    SELECT ${jobColumns} FROM job_monitors
    WHERE (? IS NULL OR app_slug = ?) AND (? IS NULL OR environment = ?)
    ORDER BY app_slug, environment, slug
  `).bind(app, app, environment, environment).all<JobRow>()
  return result.results.map(jobOf)
}

export async function registerJob(
  db: SqlDatabase,
  input: Pick<JobMonitor, "app" | "environment" | "slug" | "intervalMinutes" | "graceMinutes" | "runtimeMinutes">,
  now: number,
  sdkProjectId: number | null,
) {
  const job = await db.prepare(`
    INSERT INTO job_monitors
      (app_slug, environment, slug, interval_minutes, grace_minutes, runtime_minutes, deadline_at, sdk_project_id)
    SELECT ?, ?, ?, ?, ?, ?, ?, ?
    WHERE EXISTS (SELECT 1 FROM app_environments WHERE app_slug = ? AND environment = ?)
    ON CONFLICT (app_slug, environment, slug) DO NOTHING
    RETURNING ${jobColumns}
  `).bind(
    input.app, input.environment, input.slug, input.intervalMinutes, input.graceMinutes,
    input.runtimeMinutes, now + minute * (input.intervalMinutes + input.graceMinutes), sdkProjectId,
    input.app, input.environment,
  ).first<JobRow>()
  return job && jobOf(job)
}

export async function sdkCheckIn(
  db: SqlDatabase,
  project: number,
  environment: string,
  input: unknown,
  now: number,
): Promise<boolean> {
  if (!isRecord(input) || typeof input.monitor_slug !== "string" ||
    !/^[a-z0-9][a-z0-9-]{1,48}[a-z0-9]$/.test(input.monitor_slug) ||
    typeof input.check_in_id !== "string" ||
    !/^[0-9a-f]{32}$|^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(input.check_in_id))
    return false
  const status = input.status === "in_progress" ? "running" : input.status
  if (status !== "running" && status !== "ok" && status !== "error") return false
  const job = await db.prepare(`
    SELECT j.id FROM job_monitors j JOIN projects p ON p.id = j.sdk_project_id AND p.app_slug = j.app_slug
    WHERE j.sdk_project_id = ? AND j.environment = ? AND j.slug = ? AND j.enabled = 1
  `).bind(project, environment, input.monitor_slug).first<{ id: number }>()
  if (!job) return false
  const runId = input.check_in_id.replaceAll("-", "").toLowerCase()
  return (await checkIn(db, job.id, runId, status, now)) !== null
}

export async function readJob(db: SqlDatabase, id: number) {
  const [job, history] = await Promise.all([
    db.prepare(`SELECT ${jobColumns} FROM job_monitors WHERE id = ?`).bind(id).first<JobRow>(),
    db.prepare(`SELECT ${runColumns} FROM job_runs WHERE job_id = ? ORDER BY id DESC LIMIT 30`)
      .bind(id).all<JobRun>(),
  ])
  return job ? { ...jobOf(job), history: history.results } : null
}

export async function setJobEnabled(db: SqlDatabase, id: number, enabled: boolean, now: number) {
  const value = enabled ? 1 : 0
  const job = await db.prepare(`
    UPDATE job_monitors SET enabled = ?,
      state = CASE WHEN enabled = 0 AND ? = 1 THEN 'waiting' ELSE state END,
      deadline_at = CASE WHEN enabled = 0 AND ? = 1
        THEN ? + 60000 * (interval_minutes + grace_minutes) ELSE deadline_at END
    WHERE id = ? RETURNING ${jobColumns}
  `).bind(value, value, value, now, id).first<JobRow>()
  return job && jobOf(job)
}

export async function checkIn(
  db: SqlDatabase,
  job: number,
  runId: string,
  status: JobRun["status"],
  now: number,
) {
  const result = await db.prepare(`
    INSERT INTO job_runs (job_id, run_id, status, started_at, finished_at)
    SELECT id, ?, ?, ?, ? FROM job_monitors WHERE id = ? AND enabled = 1
    ON CONFLICT (job_id, run_id) DO UPDATE SET
      status = excluded.status, finished_at = MAX(job_runs.started_at, excluded.finished_at)
    WHERE job_runs.status = 'running' AND excluded.status <> 'running'
    RETURNING ${runColumns}
  `).bind(runId, status, now, status === "running" ? null : now, job).first<JobRun>()
  return result ?? db.prepare(`SELECT ${runColumns} FROM job_runs WHERE job_id = ? AND run_id = ?`)
    .bind(job, runId).first<JobRun>()
}

export async function detectOverdueJobs(db: SqlDatabase, now: number): Promise<void> {
  await db.prepare(`
    UPDATE job_monitors SET state = CASE state WHEN 'running' THEN 'timed_out' ELSE 'missed' END
    WHERE enabled = 1 AND state NOT IN ('missed', 'timed_out') AND deadline_at <= ?
  `).bind(now).run()
}

export async function cleanJobHistory(db: SqlDatabase, now: number): Promise<void> {
  await db.prepare(`
    DELETE FROM job_runs WHERE id IN (SELECT id FROM job_runs WHERE started_at < ? LIMIT 1000)
  `).bind(now - 31 * DAY_MS).run()
}
