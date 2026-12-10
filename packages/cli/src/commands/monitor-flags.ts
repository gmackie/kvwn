/**
 * The monitor's flags, in a module of their own so both `kvwn monitor` and bare `kvwn` accept
 * them. (root.ts cannot import monitor.ts directly: monitor.ts imports root for its shared
 * flags, and the cycle would trip module initialisation.)
 */
import { Flag } from "effect/cli"

export const monitorFlags = {
  refresh: Flag.Int("refresh").pipe(
    Flag.withDescription("Seconds between refreshes (default 5)"),
    Flag.withDefault(5),
  ),
  since: Flag.String("since").pipe(
    Flag.withDescription("Window for rates and lag: duration (15m, 2h); default 1h"),
    Flag.optional,
  ),
  pane: Flag.String("pane").pipe(
    Flag.withDescription("Pane to focus first: workers, queues or d1"),
    Flag.optional,
  ),
  once: Flag.Boolean("once").pipe(
    Flag.withDescription("Print one frame and exit, for pipes and non-interactive terminals"),
    Flag.withDefault(false),
  ),
}
