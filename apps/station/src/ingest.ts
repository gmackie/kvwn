/**
 * The door: `POST /api/<project>/envelope/` and the legacy `/store/`.
 *
 * It decides quickly and does little. An error event is checked against the limits, scrubbed,
 * trimmed, compressed and put on the queue; grouping happens later, in the consumer. Sessions
 * and client reports are only numbers, so they are added straight into hourly rows. Everything
 * else is counted and dropped, and the response tells the SDK to stop sending it.
 */

import {
  type AuthInput,
  BodyError,
  DEFAULT_BODY_LIMITS,
  EnvelopeError,
  type EnvelopeItem,
  EventError,
  type IngestTarget,
  UNSUPPORTED_CATEGORIES,
  aggregateSessionCounts,
  clientReportCounts,
  dataCategory,
  floodKey,
  isRecord,
  itemJson,
  normalizeEvent,
  parseEnvelope,
  rateLimitHeader,
  readBody,
  resolveAuth,
  scrubEvent,
  sessionCounts,
  trimEvent,
  type RateLimit,
  type SessionCounts,
} from "@kvwn/intake"
import type { Env, WaitUntil } from "./env.ts"
import { gzipJson } from "./gzip.ts"
import { sdkCheckIn } from "./jobs.ts"
import {
  BACKOFF_SECONDS,
  ISSUE_LIMITER_UNITS,
  MAX_EVENT_MESSAGE_BYTES,
  PROJECT_LIMITER_UNITS,
  UNSUPPORTED_BACKOFF_SECONDS,
  unitsPerEvent,
} from "./limits.ts"
import { PRODUCTION, type Project, projectForKey } from "./projects.ts"
import { countUsage, flushUsage, scheduleFlush } from "./usage.ts"

const CORS: Readonly<Record<string, string>> = {
  "access-control-allow-origin": "*",
  "access-control-expose-headers": "x-sentry-error, x-sentry-rate-limits, retry-after",
}

function respond(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...CORS, ...headers },
  })
}

const refuse = (status: number, detail: string): Response =>
  respond(status, { detail }, { "x-sentry-error": detail })

function preflight(): Response {
  return new Response(null, {
    status: 204,
    headers: {
      ...CORS,
      "access-control-allow-methods": "POST, OPTIONS",
      "access-control-allow-headers":
        "content-type, content-encoding, x-sentry-auth, authorization, sentry-trace, baggage",
      "access-control-max-age": "86400",
    },
  })
}

/** What one request did, gathered while its items are handled. */
interface Tally {
  eventId: string | undefined
  /** Why errors were refused, if they were. */
  refused: "rate_limited" | "over_quota" | undefined
  refusedForSeconds: number
  sessions: SessionCounts[]
}

const limitScope = (project: Project): string =>
  project.environment === PRODUCTION ? String(project.id) : `${project.id}:${project.environment}`

async function takeEvent(
  payload: unknown,
  envelopeEventId: unknown,
  project: Project,
  env: Env,
  tally: Tally,
  now: number,
): Promise<void> {
  if (project.pausedUntil > now) {
    countUsage(project, now, "error", "over_quota")
    tally.refused = "over_quota"
    // Ask again within the hour, in case the cap is raised before midnight.
    tally.refusedForSeconds = Math.min(3600, Math.ceil((project.pausedUntil - now) / 1000))
    return
  }
  if (!isRecord(payload)) {
    countUsage(project, now, "error", "invalid")
    return
  }
  const refuseForAMinute = () => {
    countUsage(project, now, "error", "rate_limited")
    tally.refused = "rate_limited"
    tally.refusedForSeconds = BACKOFF_SECONDS
  }

  const projectUnits = unitsPerEvent(PROJECT_LIMITER_UNITS, project.limits.eventsPerMinute)
  if (
    !(await env.PROJECT_LIMITER.limit({ key: `p:${limitScope(project)}`, delta: projectUnits }))
      .success
  ) {
    return refuseForAMinute()
  }

  const scrubbed = scrubEvent(
    { ...payload, environment: project.environment },
    { keepUserFields: project.keepUserFields },
  ).event
  const event = normalizeEvent(scrubbed, { now, envelopeEventId })
  const issueUnits = unitsPerEvent(ISSUE_LIMITER_UNITS, project.limits.issueEventsPerMinute)
  const issueKey = `i:${limitScope(project)}:${floodKey(event)}`
  if (!(await env.ISSUE_LIMITER.limit({ key: issueKey, delta: issueUnits })).success) {
    return refuseForAMinute()
  }

  // The id kvwn uses is the one it answers with, so write it back before storing.
  const trimmed = trimEvent({ ...scrubbed, event_id: event.eventId }).event
  const gz = await gzipJson(trimmed)
  if (gz.byteLength > MAX_EVENT_MESSAGE_BYTES) {
    countUsage(project, now, "error", "too_large")
    return
  }
  const queued = {
    kind: "event" as const,
    projectId: project.id,
    eventId: event.eventId,
    receivedAt: now,
    gz,
  }
  await env.QUEUE.send(
    project.environment === PRODUCTION
      ? { ...queued, v: 1 }
      : { ...queued, v: 2, environment: project.environment },
    { contentType: "v8" },
  )
  tally.eventId ??= event.eventId
}

function requestTally(): Tally {
  return { eventId: undefined, refused: undefined, refusedForSeconds: 0, sessions: [] }
}

// A Tail Worker has already identified the project from its Cloudflare producer binding.
export async function queueRuntimeError(payload: unknown, project: Project, env: Env, now: number) {
  await takeEvent(payload, undefined, project, env, requestTally(), now)
}

async function takeItem(
  item: EnvelopeItem,
  envelopeEventId: unknown,
  project: Project,
  env: Env,
  tally: Tally,
  now: number,
): Promise<void> {
  const category = dataCategory(item.type)
  try {
    switch (item.type) {
      case "event":
        return await takeEvent(itemJson(item), envelopeEventId, project, env, tally, now)
      case "check_in": {
        const units = unitsPerEvent(PROJECT_LIMITER_UNITS, project.limits.eventsPerMinute)
        if (!(await env.PROJECT_LIMITER.limit({ key: `m:${limitScope(project)}`, delta: units })).success) {
          countUsage(project, now, "monitor", "rate_limited")
          return
        }
        const accepted = await sdkCheckIn(env.DB, project.id, project.environment, itemJson(item), now)
        countUsage(project, now, "monitor", accepted ? "accepted" : "invalid")
        return
      }
      case "session":
      case "sessions": {
        const units = unitsPerEvent(PROJECT_LIMITER_UNITS, project.limits.eventsPerMinute)
        if (
          !(await env.PROJECT_LIMITER.limit({ key: `p:${limitScope(project)}`, delta: units }))
            .success
        ) {
          countUsage(project, now, "session", "rate_limited")
          return
        }
        const payload = itemJson(item)
        const counts =
          item.type === "session"
            ? sessionCounts(payload, now)
            : aggregateSessionCounts(payload, now)
        tally.sessions.push(...counts)
        countUsage(project, now, "session", counts.length > 0 ? "accepted" : "invalid")
        return
      }
      case "client_report":
        for (const dropped of clientReportCounts(itemJson(item))) {
          countUsage(project, now, dropped.category, `client:${dropped.reason}`, dropped.quantity)
        }
        return
      default:
        // Transactions, replays, profiles, attachments, logs: counted, never stored.
        countUsage(project, now, category, "unsupported")
    }
  } catch (error) {
    // A payload kvwn cannot read is the sender's problem and is counted. Anything else (the
    // queue or the database failing) is ours, and must surface as a 500, not as a quiet loss.
    if (!(error instanceof EnvelopeError) && !(error instanceof EventError)) throw error
    countUsage(project, now, category, "invalid")
  }
}

async function writeSessions(env: Env, project: Project, sessions: SessionCounts[]): Promise<void> {
  if (sessions.length === 0) return
  await env.DB.batch(
    sessions.map((s) =>
      env.DB.prepare(
        "INSERT INTO session_hourly (project_id, release, environment, hour, started, exited, errored, crashed, abnormal) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (project_id, release, environment, hour) DO UPDATE SET started = started + excluded.started, exited = exited + excluded.exited, errored = errored + excluded.errored, crashed = crashed + excluded.crashed, abnormal = abnormal + excluded.abnormal",
      ).bind(
        project.id,
        s.release,
        project.environment,
        s.hour,
        s.started,
        s.exited,
        s.errored,
        s.crashed,
        s.abnormal,
      ),
    ),
  )
}

/** The header that tells an SDK what to stop sending, and for how long. */
function limitsFor(project: Project, tally: Tally): string {
  const limits: RateLimit[] = []
  if (tally.refused) {
    limits.push({ seconds: tally.refusedForSeconds, categories: ["error"], reason: tally.refused })
  }
  limits.push({
    seconds: UNSUPPORTED_BACKOFF_SECONDS,
    categories: project.dropTransactions
      ? ["transaction", ...UNSUPPORTED_CATEGORIES]
      : UNSUPPORTED_CATEGORIES,
    scope: "organization",
    reason: "unsupported",
  })
  return rateLimitHeader(limits)
}

export async function handleIngest(
  request: Request,
  env: Env,
  ctx: WaitUntil,
  target: IngestTarget,
  now: number = Date.now(),
): Promise<Response> {
  if (request.method === "OPTIONS") return preflight()
  if (request.method !== "POST") return refuse(405, "use POST")

  // Check the key before reading anything, so a request without a valid one costs nearly
  // nothing. Only a tunnelled envelope carries its key inside the body.
  const authInput: AuthInput = {
    url: new URL(request.url),
    header: (name) => request.headers.get(name),
  }
  const check = async (publicKey: string): Promise<Project | Response> => {
    const found = await projectForKey(env.DB, publicKey, now)
    if (!found || !found.keyActive || found.id !== target.projectId) {
      return refuse(403, "this DSN key is not valid for this project")
    }
    const origin = request.headers.get("origin")
    if (found.allowedOrigins && origin !== null && !found.allowedOrigins.includes(origin)) {
      return refuse(403, "this origin may not use this DSN key")
    }
    return found
  }
  let auth = resolveAuth(authInput)
  let checked = auth ? await check(auth.publicKey) : undefined
  if (checked instanceof Response) return checked

  if (Number(request.headers.get("content-length") ?? 0) > DEFAULT_BODY_LIMITS.maxCompressed) {
    return refuse(413, "the request body is too large")
  }
  let bytes: Uint8Array
  try {
    bytes = await readBody(request.body, request.headers.get("content-encoding"))
  } catch (error) {
    if (!(error instanceof BodyError)) throw error
    return refuse(
      error.reason === "too_large" ? 413 : error.reason === "bad_encoding" ? 400 : 415,
      error.message,
    )
  }

  let items: ReadonlyArray<EnvelopeItem>
  let envelopeHeader: Readonly<Record<string, unknown>> = {}
  if (target.endpoint === "store") {
    items = [{ type: "event", header: { type: "event" }, payload: bytes }]
  } else {
    try {
      const envelope = parseEnvelope(bytes)
      items = envelope.items
      envelopeHeader = envelope.header
    } catch (error) {
      if (!(error instanceof EnvelopeError)) throw error
      return refuse(400, error.message)
    }
  }

  if (!checked) {
    auth = resolveAuth({ ...authInput, envelopeHeader })
    if (!auth) return refuse(401, "no DSN key in the request")
    checked = await check(auth.publicKey)
    if (checked instanceof Response) return checked
  }
  const project = checked

  const tally = requestTally()
  for (const item of items) {
    await takeItem(item, envelopeHeader.event_id, project, env, tally, now)
  }

  if (tally.sessions.length === 0) {
    // Nothing else to write, so the counts wait for the next scheduled write: a flood of
    // refusals must not cost a database write each.
    scheduleFlush(env.DB, ctx, now)
  }
  ctx.waitUntil(
    Promise.all([
      writeSessions(env, project, tally.sessions),
      // This request is writing anyway, so its counts go with it.
      tally.sessions.length > 0 ? flushUsage(env.DB, now, true) : undefined,
    ]).catch((error: unknown) => {
      // The response has gone; all that can be done is to say so in the Worker's own log.
      console.error(
        "kvwn: could not write sessions or counts",
        error instanceof Error ? error.message : error,
      )
    }),
  )

  const headers = { "x-sentry-rate-limits": limitsFor(project, tally) }
  if (tally.refused) {
    return respond(
      429,
      {
        detail:
          tally.refused === "over_quota"
            ? "this project is over its daily limit"
            : "too many events; slow down",
      },
      { ...headers, "retry-after": String(tally.refusedForSeconds) },
    )
  }
  return respond(200, tally.eventId ? { id: tally.eventId } : {}, headers)
}
