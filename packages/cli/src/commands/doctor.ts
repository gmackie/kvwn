import { authFixHint, CloudflareApi, type CloudflareApiError, Telemetry, Workers } from "@kvwn/core"
import { Console, Effect, Option, Schema } from "effect"
import { Command } from "effect/cli"
import { toJson } from "../output.ts"
import { root } from "../root.ts"
import { credentialSource, withApi } from "../runtime.ts"

export interface ProbeResult {
  readonly name: string
  readonly ok: boolean
  readonly detail: string
  readonly fix?: string | undefined
}

export interface DoctorReport {
  readonly credential: string
  readonly account: string
  readonly probes: ReadonlyArray<ProbeResult>
}

export const renderDoctor = (report: DoctorReport): string => {
  const lines = [`credential  ${report.credential}`, `account     ${report.account}`, ""]
  for (const p of report.probes) {
    lines.push(`${p.ok ? "✓" : "✗"} ${p.name.padEnd(12)} ${p.detail}`)
    if (!p.ok && p.fix) lines.push(`  ${" ".repeat(12)} fix: ${p.fix}`)
  }
  return lines.join("\n")
}

/** Run one check, turning a failure into a line rather than an exit. */
const probe = <A>(
  name: string,
  effect: Effect.Effect<A, CloudflareApiError>,
  describe: (value: A) => string,
): Effect.Effect<ProbeResult> =>
  effect.pipe(
    Effect.map((value): ProbeResult => ({ name, ok: true, detail: describe(value) })),
    Effect.catchTag(
      "CloudflareApiError",
      (e): Effect.Effect<ProbeResult> =>
        Effect.succeed({
          name,
          ok: false,
          detail: `${e.message}${e.status ? ` (HTTP ${e.status})` : ""}`,
          fix: authFixHint(e),
        }),
    ),
    Effect.orElseSucceed(() => ({ name, ok: false, detail: "unexpected failure" })),
  )

export const doctor = Command.make("doctor", {}, () =>
  Effect.gen(function* () {
    const { json, account } = yield* root
    yield* withApi(Option.getOrUndefined(account))(
      Effect.gen(function* () {
        const api = yield* CloudflareApi
        const workers = yield* Workers
        const telemetry = yield* Telemetry
        const now = Date.now()

        const probes = [
          yield* probe("workers", workers.list, (list) => `${list.length} workers`),
          yield* probe(
            "telemetry",
            telemetry.fleetStats({ from: now - 3_600_000, to: now }),
            (stats) => `fleet metrics for ${stats.size} workers in the last hour`,
          ),
          yield* probe(
            "scripts",
            api.get("/workers/scripts", Schema.Unknown),
            () => "script listing readable",
          ),
        ]

        const report: DoctorReport = {
          credential: credentialSource(),
          account: api.accountId,
          probes,
        }
        yield* Console.log(json ? toJson(report) : renderDoctor(report))
        if (probes.some((p) => !p.ok)) process.exitCode = 1
      }),
    )
  }),
).pipe(
  Command.withDescription(
    "Show the Cloudflare credential and account in use, and probe each capability",
  ),
)
