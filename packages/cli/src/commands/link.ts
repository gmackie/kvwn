import { resolve } from "node:path"
import { KvwnConfigStore } from "@kvwn/core"
import { Console, Effect, Option } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { toJson } from "../output.ts"
import { root } from "../root.ts"
import { withRegistry } from "../runtime.ts"

export const link = Command.make(
  "link",
  {
    worker: Argument.String("worker").pipe(Argument.withDescription("Worker script name")),
    path: Argument.String("path").pipe(
      Argument.withDescription("Local checkout directory (default: cwd)"),
      Argument.optional,
    ),
    remove: Flag.Boolean("remove").pipe(
      Flag.withDescription("Remove the pin"),
      Flag.withDefault(false),
    ),
  },
  ({ worker, path, remove }) =>
    Effect.gen(function* () {
      const { json } = yield* root
      yield* withRegistry(
        Effect.gen(function* () {
          const store = yield* KvwnConfigStore
          const target = resolve(Option.getOrElse(path, () => process.cwd()))
          const next = yield* store.update((c) => {
            const links = { ...c.links }
            if (remove) delete links[worker]
            else links[worker] = target
            return { ...c, links }
          })
          yield* Console.log(
            json
              ? toJson({ worker, path: remove ? null : target, links: next.links ?? {} })
              : remove
                ? `unlinked ${worker}`
                : `${worker} → ${target}`,
          )
        }),
      )
    }),
).pipe(Command.withDescription("Pin a local checkout for a worker (overrides registry discovery)"))
