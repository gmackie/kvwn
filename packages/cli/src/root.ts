import { Effect } from "effect"
import { Command, Flag } from "effect/cli"
import { monitorFlags } from "./commands/monitor-flags.ts"

const sharedFlags = {
  json: Flag.Boolean("json").pipe(
    Flag.withDescription("Emit machine-readable JSON"),
    Flag.withDefault(false),
  ),
  account: Flag.String("account").pipe(
    Flag.withDescription(
      "Cloudflare account id (defaults to CLOUDFLARE_ACCOUNT_ID, ~/.kvwn/config.json, or the only visible account)",
    ),
    Flag.optional,
  ),
}

/**
 * The command that carries the shared flags. Subcommands read them with `yield* root`; the root's
 * own handler cannot (its command context is only provided to descendants — "Service not found"
 * at runtime) and receives the parsed flags as its argument instead.
 */
const base = Command.make("kvwn", monitorFlags).pipe(
  Command.withDescription(
    "Live monitor for Cloudflare Workers, Queues and D1; subcommands dig into one worker",
  ),
  Command.withSharedFlags(sharedFlags),
)

/**
 * Root command; subcommands read the shared flags via `yield* root`.
 *
 * Run bare, `kvwn` is the monitor: this is a monitoring tool, and the bare command should be the
 * screen, the way `top` is. The monitor module is imported lazily so `kvwn logs` never loads it.
 */
export const root = base.pipe(
  Command.withHandler(({ json, account, refresh, since, pane, once }) =>
    Effect.gen(function* () {
      const { runMonitorCommand } = yield* Effect.promise(() => import("./commands/monitor.ts"))
      yield* runMonitorCommand({ refresh, since, pane, once, json, account })
    }),
  ),
)
