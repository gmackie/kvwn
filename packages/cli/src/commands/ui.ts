import { Effect, Option } from "effect"
import { Command, Flag } from "effect/cli"
import { root } from "../root.ts"
import { startServer } from "../server/server.ts"

export const ui = Command.make(
  "ui",
  {
    port: Flag.Int("port").pipe(
      Flag.withDescription("Port to listen on"),
      Flag.withDefault(4747),
    ),
    open: Flag.Boolean("open").pipe(
      Flag.withDescription("Open the UI in your browser once the server is up"),
      Flag.withDefault(false),
    ),
  },
  ({ port, open }) =>
    Effect.gen(function* () {
      const { account } = yield* root
      yield* startServer({ port, open, account: Option.getOrUndefined(account) })
    }),
).pipe(Command.withDescription("Serve the local web UI (fleet, worker detail) on localhost"))
