import { type Deployment, resolveWorker, type Version, Workers } from "@kvwn/core"
import { Console, Effect, Option } from "effect"
import { Argument, Command } from "effect/cli"
import { relativeTime, renderTable, toJson } from "../output.ts"
import { root } from "../root.ts"
import { withApi } from "../runtime.ts"

/** Deployments joined with versions; one row per (deployment, version) with rollout share. */
export const renderDeploys = (
  deployments: ReadonlyArray<Deployment>,
  versions: ReadonlyArray<Version>,
  now = new Date(),
): string => {
  const byId = new Map(versions.map((v) => [v.id, v]))
  const rows: Array<ReadonlyArray<string | number | undefined>> = []
  for (const d of deployments) {
    d.versions.forEach((v, i) => {
      const first = i === 0
      rows.push([
        first ? relativeTime(d.createdOn, now) : "",
        first ? d.id.slice(0, 8) : "",
        byId.get(v.versionId)?.number,
        v.versionId,
        v.percentage,
        first ? d.authorEmail : "",
        first ? d.triggeredBy : "",
      ])
    })
  }
  return renderTable(
    ["WHEN", "DEPLOYMENT", "VERSION#", "VERSION_ID", "ROLLOUT%", "BY", "TRIGGER"],
    rows,
  )
}

export const deploys = Command.make(
  "deploys",
  { name: Argument.String("name").pipe(Argument.withDescription("Worker name (prefix ok)")) },
  ({ name }) =>
    Effect.gen(function* () {
      const { json, account } = yield* root
      yield* withApi(Option.getOrUndefined(account))(
        Effect.gen(function* () {
          const worker = yield* resolveWorker(name)
          const workers = yield* Workers
          const [deployments, versions] = yield* Effect.all(
            [workers.deployments(worker), workers.versions(worker)],
            { concurrency: 2 },
          )
          if (json) {
            const byId = new Map(versions.map((v) => [v.id, v]))
            yield* Console.log(
              toJson(
                deployments.map((d) => ({
                  ...d,
                  versions: d.versions.map((v) => ({ ...v, version: byId.get(v.versionId) })),
                })),
              ),
            )
          } else {
            yield* Console.log(renderDeploys(deployments, versions))
          }
        }),
      )
    }),
).pipe(Command.withDescription("Deployment history with version numbers and rollout"))
