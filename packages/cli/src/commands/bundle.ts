import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { Bundle, ObservabilityDisabled, parseSinceEffect, resolveWorker, Station, Workers } from "@kvwn/core"
import { Console, Effect, Option } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { UsageError } from "../errors.ts"
import { toJson } from "../output.ts"
import { root } from "../root.ts"
import { withApi, withStation } from "../runtime.ts"
import { parseStatusFlag } from "./logs.ts"

export const bundle = Command.make(
  "bundle",
  {
    name: Argument.String("name").pipe(Argument.withDescription("Worker name (prefix ok)"), Argument.optional),
    incident: Flag.Int("incident").pipe(Flag.withDescription("Export evidence for a station incident"), Flag.optional),
    since: Flag.String("since").pipe(
      Flag.withDescription("Window start: duration (15m, 2h, 1d) or ISO time; default 1h"),
      Flag.optional,
    ),
    until: Flag.String("until").pipe(
      Flag.withDescription("Window end; default now"),
      Flag.optional,
    ),
    status: Flag.String("status").pipe(
      Flag.withDescription('"error" (outcome != ok or status >= 500) or an HTTP status code'),
      Flag.optional,
    ),
    path: Flag.String("path").pipe(
      Flag.withDescription("Request path filter (/api/*)"),
      Flag.optional,
    ),
    requestId: Flag.String("request-id").pipe(
      Flag.withDescription("Only this request id"),
      Flag.optional,
    ),
    search: Flag.String("search").pipe(
      Flag.withDescription("Full-text search across logs"),
      Flag.optional,
    ),
    limit: Flag.Int("limit").pipe(
      Flag.withDescription("Max invocations (default 200)"),
      Flag.withDefault(200),
    ),
    top: Flag.Int("top").pipe(
      Flag.withDescription("Max error groups (default 10)"),
      Flag.withDefault(10),
    ),
    out: Flag.String("out").pipe(
      Flag.withDescription("Output directory (default ~/.kvwn/bundles/<worker>/<timestamp>)"),
      Flag.optional,
    ),
  },
  ({ name, incident, since, until, status, path, requestId, search, limit, top, out }) =>
    Effect.gen(function* () {
      const { json, account } = yield* root
      if (Option.isSome(incident)) {
        if (Option.isSome(name) || incident.value < 1)
          return yield* new UsageError({ message: "Use --incident with a positive incident ID and omit the Worker name." })
        const id = incident.value
        const evidence = yield* withStation(Effect.gen(function* () {
          return yield* (yield* Station).incidentBundle(id)
        }))
        if (Option.isNone(out)) return yield* Console.log(toJson(evidence))
        const dir = out.value
        const destination = join(dir, `incident-${id}.json`)
        yield* Effect.tryPromise({
          try: async () => {
            await mkdir(dir, { recursive: true, mode: 0o700 })
            await writeFile(destination, toJson(evidence) + "\n", { flag: "wx", mode: 0o600 })
          },
          catch: () => new UsageError({ message: `Could not create ${destination}. Choose an output path without an existing export.` }),
        })
        return yield* Console.log(json ? toJson({ path: destination }) : `Bundle written to ${destination}`)
      }
      if (Option.isNone(name))
        return yield* new UsageError({ message: "Specify a Worker name or --incident." })
      const workerName = name.value
      const window = yield* parseSinceEffect(
        Option.getOrUndefined(since),
        Option.getOrUndefined(until),
      )
      const statusFilter = yield* Effect.try({
        try: () => parseStatusFlag(Option.getOrUndefined(status)),
        catch: (e) => e as UsageError,
      })
      yield* withApi(Option.getOrUndefined(account))(
        Effect.gen(function* () {
          const worker = yield* resolveWorker(workerName)
          const settings = yield* (yield* Workers).settings(worker)
          if (!settings.observability.enabled) return yield* new ObservabilityDisabled({ worker })
          const result = yield* (yield* Bundle).build({
            worker,
            from: window.from,
            to: window.to,
            limit,
            topErrors: top,
            status: statusFilter,
            path: Option.getOrUndefined(path),
            requestId: Option.getOrUndefined(requestId),
            search: Option.getOrUndefined(search),
            outDir: Option.getOrUndefined(out),
          })
          if (json) {
            yield* Console.log(toJson(result))
            return
          }
          const s = result.stats
          yield* Console.log(
            [
              `bundle written: ${result.dir}`,
              `  ${s.invocations} invocations · ${s.errorGroups} error groups · ${s.resolvedFrames} frames resolved (${s.unresolvedFrames} raw) · ${s.snippets} snippets`,
              "",
              "suggested first checks:",
              ...result.checks.map((c, i) => `  ${i + 1}. ${c}`),
              "",
              `start here: ${result.readmePath}`,
            ].join("\n"),
          )
        }),
      )
    }),
).pipe(
  Command.withDescription(
    "Build an agent-ready context bundle (logs, errors, deploys, config, resolved source)",
  ),
)
