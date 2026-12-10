import {
  type Invocation,
  matchesFilters,
  ObservabilityDisabled,
  parseSinceEffect,
  resolveWorker,
  Tail,
  type TailEvent,
  Telemetry,
  Workers,
} from "@kvwn/core"
import { Console, Effect, Option, Stream } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { UsageError } from "../errors.ts"
import { formatLogArgs, timeOfDay, toJson, triggerLabel } from "../output.ts"
import { root } from "../root.ts"
import { withApi } from "../runtime.ts"

/** `error` | `2xx`..`5xx` | numeric status; throws UsageError otherwise. */
export const parseStatusFlag = (
  raw: string | undefined,
): "error" | "2xx" | "3xx" | "4xx" | "5xx" | number | undefined => {
  if (raw === undefined) return undefined
  if (raw === "error") return "error"
  if (raw === "2xx" || raw === "3xx" || raw === "4xx" || raw === "5xx") return raw
  const n = Number(raw)
  if (Number.isInteger(n) && n >= 100 && n <= 599) return n
  throw new UsageError({
    message: `--status must be "error", a class like 5xx, or an HTTP status code, got "${raw}"`,
  })
}

const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`

/** One header line per invocation, then indented log lines and exception first lines. */
export const renderLogs = (invocations: ReadonlyArray<Invocation>): string => {
  if (invocations.length === 0) return "no invocations in window"
  const lines: Array<string> = []
  for (const inv of invocations) {
    const parts: Array<string> = []
    if (inv.logs.length > 0) parts.push(count(inv.logs.length, "log"))
    if (inv.exceptions.length > 0) parts.push(count(inv.exceptions.length, "exception"))
    const summary = parts.length > 0 ? `  [${parts.join(", ")}]` : ""
    lines.push(
      [
        timeOfDay(inv.timestamp),
        inv.outcome.padEnd(14),
        String(inv.status ?? "-").padEnd(4),
        triggerLabel(inv.trigger).padEnd(40),
        inv.durationMs === undefined ? "-" : `${Math.round(inv.durationMs)}ms`,
      ].join("  ") + summary,
    )
    for (const log of inv.logs) {
      lines.push(`    ${log.level.padEnd(5)} ${formatLogArgs(log.message)}`)
    }
    for (const ex of inv.exceptions) {
      lines.push(`    !!    ${ex.name}: ${ex.message.split("\n", 1)[0]}`)
      const frame = ex.frames[0]
      if (frame) lines.push(`          ${frame.raw}`)
    }
  }
  return lines.join("\n")
}

// ── --follow helpers (pure, unit-tested) ────────────────────────────

export interface FollowConflicts {
  readonly since?: string | undefined
  readonly until?: string | undefined
  readonly limit?: number | undefined
  readonly requestId?: string | undefined
}

/** Window/limit/request-id flags make no sense for a live tail. */
export const followUsageError = (flags: FollowConflicts): UsageError | undefined => {
  const given: Array<string> = []
  if (flags.since !== undefined) given.push("--since")
  if (flags.until !== undefined) given.push("--until")
  if (flags.limit !== undefined) given.push("--limit")
  if (flags.requestId !== undefined) given.push("--request-id")
  if (given.length === 0) return undefined
  return new UsageError({ message: `${given.join(", ")} cannot be combined with --follow` })
}

export interface LogFilters {
  readonly status?: "error" | "2xx" | "3xx" | "4xx" | "5xx" | number | undefined
  readonly path?: string | undefined
  readonly search?: string | undefined
}

/** Same semantics as the server-side filters in `Telemetry.events`, applied to a live invocation. */
export const matchesLogFilters = (inv: Invocation, filters: LogFilters): boolean => {
  if (!matchesFilters(inv, { status: filters.status, path: filters.path })) return false
  if (filters.search) {
    const needle = filters.search.toLowerCase()
    const haystack = [
      ...inv.logs.map((l) => formatLogArgs(l.message, Number.POSITIVE_INFINITY)),
      ...inv.exceptions.map((e) => `${e.name}: ${e.message}`),
    ]
      .join("\n")
      .toLowerCase()
    if (!haystack.includes(needle)) return false
  }
  return true
}

/**
 * One tail event → printable text. Invocations render exactly like historical logs (NDJSON with
 * --json); reconnect/info markers render as `--- …` lines regardless of mode.
 */
export const renderTailEvent = (event: TailEvent, json: boolean): string => {
  switch (event._tag) {
    case "invocation":
      return json ? JSON.stringify(event.invocation) : renderLogs([event.invocation])
    case "reconnected":
      return `--- reconnected (attempt ${event.attempt})`
    case "info":
      return `--- ${event.message}`
  }
}

export const logs = Command.make(
  "logs",
  {
    name: Argument.String("name").pipe(Argument.withDescription("Worker name (prefix ok)")),
    follow: Flag.Boolean("follow").pipe(
      Flag.withDescription("Live tail: stream invocations as they happen (Ctrl+C to stop)"),
      Flag.withDefault(false),
    ),
    since: Flag.String("since").pipe(
      Flag.withDescription("Window start: duration (15m, 2h, 1d) or ISO time; default 1h"),
      Flag.optional,
    ),
    until: Flag.String("until").pipe(
      Flag.withDescription("Window end: duration or ISO time; default now"),
      Flag.optional,
    ),
    status: Flag.String("status").pipe(
      Flag.withDescription('"error" (outcome != ok or status >= 500) or an HTTP status code'),
      Flag.optional,
    ),
    path: Flag.String("path").pipe(
      Flag.withDescription("Request path filter; trailing * matches a prefix (/api/*)"),
      Flag.optional,
    ),
    requestId: Flag.String("request-id").pipe(
      Flag.withDescription("Only this request id"),
      Flag.optional,
    ),
    search: Flag.String("search").pipe(
      Flag.withDescription("Full-text search across log messages"),
      Flag.optional,
    ),
    limit: Flag.Int("limit").pipe(
      Flag.withDescription("Max invocations (default 50)"),
      Flag.optional,
    ),
  },
  ({ name, follow, since, until, status, path, requestId, search, limit }) =>
    Effect.gen(function* () {
      const { json, account } = yield* root
      const statusFilter = yield* Effect.try({
        try: () => parseStatusFlag(Option.getOrUndefined(status)),
        catch: (e) => e as UsageError,
      })
      const filters: LogFilters = {
        status: statusFilter,
        path: Option.getOrUndefined(path),
        search: Option.getOrUndefined(search),
      }

      if (follow) {
        const conflict = followUsageError({
          since: Option.getOrUndefined(since),
          until: Option.getOrUndefined(until),
          limit: Option.getOrUndefined(limit),
          requestId: Option.getOrUndefined(requestId),
        })
        if (conflict) return yield* conflict
        return yield* withApi(Option.getOrUndefined(account))(
          Effect.gen(function* () {
            const worker = yield* resolveWorker(name)
            if (!json) yield* Console.error(`tailing ${worker} (Ctrl+C to stop)`)
            yield* (yield* Tail).open(worker, { filters: { search: filters.search } }).pipe(
              Stream.filter(
                (event) =>
                  event._tag !== "invocation" || matchesLogFilters(event.invocation, filters),
              ),
              Stream.runForEach((event) =>
                event._tag === "invocation" || !json
                  ? Console.log(renderTailEvent(event, json))
                  : Console.error(renderTailEvent(event, json)),
              ),
            )
          }),
        )
      }

      const window = yield* parseSinceEffect(
        Option.getOrUndefined(since),
        Option.getOrUndefined(until),
      )
      yield* withApi(Option.getOrUndefined(account))(
        Effect.gen(function* () {
          const worker = yield* resolveWorker(name)
          const settings = yield* (yield* Workers).settings(worker)
          if (!settings.observability.enabled) {
            return yield* new ObservabilityDisabled({ worker })
          }
          const page = yield* (yield* Telemetry).events({
            worker,
            from: window.from,
            to: window.to,
            limit: Option.getOrElse(limit, () => 50),
            status: statusFilter,
            path: filters.path,
            requestId: Option.getOrUndefined(requestId),
            search: filters.search,
          })
          for (const warning of page.warnings ?? []) {
            yield* Console.error(`warning: ${warning}`)
          }
          yield* Console.log(json ? toJson(page.invocations) : renderLogs(page.invocations))
          if (!json && page.nextCursor) {
            yield* Console.error(`(more available; raise --limit or narrow --since)`)
          }
        }),
      )
    }),
).pipe(
  Command.withDescription("Recent invocations with their logs and exceptions (--follow to tail)"),
)
