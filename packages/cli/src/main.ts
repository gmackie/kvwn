import { NodeRuntime, NodeServices } from "@effect/platform-node"
import {
  type CloudflareApiError,
  exitCodeFor,
  type ObservabilityDisabled,
  type WorkerNotFound,
} from "@kvwn/core"
import { Cause, Console, Effect, Option } from "effect"
import { Command } from "effect/cli"
import { commands } from "./commands/index.ts"
import { root } from "./root.ts"
import { VERSION } from "./version.ts"

const cli = root.pipe(Command.withSubcommands(commands))

const describe = (e: unknown): string => {
  if (typeof e === "object" && e !== null && "_tag" in e) {
    const err = e as {
      _tag: string
      message?: string
      hint?: string
      candidates?: ReadonlyArray<string>
    }
    switch (err._tag) {
      case "AuthError":
        return `auth: ${err.message}\n  fix: ${err.hint}`
      case "CloudflareApiError": {
        const api = e as CloudflareApiError
        return api.isAuthError
          ? `cloudflare: ${api.message} (${api.endpoint})\n  fix: the token cannot access this endpoint; set CLOUDFLARE_API_TOKEN to an API token with the needed scope (Workers Observability: Read for logs/errors)`
          : `cloudflare: ${api.message}`
      }
      case "WorkerNotFound":
        return `unknown worker "${(e as WorkerNotFound).name}". candidates: ${err.candidates?.join(", ") || "none"}`
      case "ObservabilityDisabled":
        return `observability is disabled for ${(e as ObservabilityDisabled).worker}\n  fix: set [observability] enabled = true in wrangler.toml and redeploy`
      case "InvalidDuration":
        return `${err.message}`
      case "StationError":
        return `station: ${err.message}${err.hint ? `\n  fix: ${err.hint}` : ""}`
      default:
        return err.message ?? err._tag
    }
  }
  return String(e)
}

const program = Command.run(cli, { version: VERSION }).pipe(
  Effect.catchCause((cause) =>
    Effect.gen(function* () {
      const found = Cause.findErrorOption(cause)
      if (Option.isNone(found)) {
        // defect or interruption
        yield* Console.error(`kvwn: unexpected failure\n${Cause.pretty(cause)}`)
        process.exitCode = 1
        return
      }
      const err: unknown = found.value
      // CLI parse errors and --help are rendered by Command.run; only report domain errors.
      const tag = (err as { _tag?: string })._tag
      if (
        tag === "ShowHelp" ||
        tag === "UserError" ||
        tag?.startsWith("Missing") ||
        tag?.startsWith("Unrecognized")
      ) {
        process.exitCode = 1
        return
      }
      yield* Console.error(`kvwn: ${describe(err)}`)
      process.exitCode = exitCodeFor(err)
    }),
  ),
)

NodeRuntime.runMain(program.pipe(Effect.provide(NodeServices.layer)), {
  disableErrorReporting: true,
})
