import {
  type ErrorGroup,
  ObservabilityDisabled,
  parseSinceEffect,
  resolveWorker,
  Telemetry,
  Workers,
} from "@kvwn/core"
import { Console, Effect, Option } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { relativeTime, toJson, triggerLabel } from "../output.ts"
import { root } from "../root.ts"
import { withApi } from "../runtime.ts"

/** Grouped cards, separated by a blank line. */
export const renderErrors = (groups: ReadonlyArray<ErrorGroup>, now = new Date()): string => {
  if (groups.length === 0) return "no errors in window"
  return groups
    .map((g) => {
      const lines = [
        `${g.count}x  ${g.message.split("\n", 1)[0]}`,
        `     first ${relativeTime(g.firstSeen, now)}  last ${relativeTime(g.lastSeen, now)}`,
      ]
      const s = g.sample
      if (s) {
        const where = `${triggerLabel(s.trigger)} → ${s.status ?? "-"} ${s.outcome}`
        lines.push(`     sample ${s.requestId}  ${where}`)
        const frame = s.exceptions[0]?.frames[0]
        if (frame) lines.push(`       ${frame.raw}`)
      }
      return lines.join("\n")
    })
    .join("\n\n")
}

export const errors = Command.make(
  "errors",
  {
    name: Argument.String("name").pipe(Argument.withDescription("Worker name (prefix ok)")),
    since: Flag.String("since").pipe(
      Flag.withDescription("Window start: duration (15m, 2h, 1d) or ISO time; default 1h"),
      Flag.optional,
    ),
    until: Flag.String("until").pipe(
      Flag.withDescription("Window end: duration or ISO time; default now"),
      Flag.optional,
    ),
    top: Flag.Int("top").pipe(
      Flag.withDescription("How many error groups to show (default 10)"),
      Flag.withDefault(10),
    ),
  },
  ({ name, since, until, top }) =>
    Effect.gen(function* () {
      const { json, account } = yield* root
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
          const groups = yield* (yield* Telemetry).errorGroups({
            worker,
            from: window.from,
            to: window.to,
            top,
          })
          yield* Console.log(json ? toJson(groups) : renderErrors(groups))
        }),
      )
    }),
).pipe(Command.withDescription("Top error groups for a worker, with a sample invocation each"))
