import { Registry, type RegistryEntry } from "@kvwn/core"
import { Console, Effect } from "effect"
import { Command } from "effect/cli"
import { renderTable, toJson } from "../output.ts"
import { root } from "../root.ts"
import { withRegistry } from "../runtime.ts"

export const renderRegistry = (entries: ReadonlyArray<RegistryEntry>) =>
  renderTable(
    ["WORKER", "REPO", "ENV", "LOCAL"],
    entries.map((e) => [e.worker, e.repo, e.env, e.localPaths[0]]),
  )

const sync = Command.make("sync", {}, () =>
  Effect.gen(function* () {
    const { json } = yield* root
    yield* withRegistry(
      Effect.gen(function* () {
        const entries = yield* (yield* Registry).sync
        yield* Console.log(
          json
            ? toJson(entries)
            : `${renderRegistry(entries)}\n\n${entries.length} workers registered`,
        )
      }),
    )
  }),
).pipe(
  Command.withDescription(
    "Rebuild the worker → repo registry from forge inventory and wrangler configs",
  ),
)

const list = Command.make("list", {}, () =>
  Effect.gen(function* () {
    const { json } = yield* root
    yield* withRegistry(
      Effect.gen(function* () {
        const entries = yield* (yield* Registry).entries
        yield* Console.log(json ? toJson(entries) : renderRegistry(entries))
      }),
    )
  }),
).pipe(Command.withDescription("Show the cached registry"))

export const registry = Command.make("registry", {}, () =>
  Effect.gen(function* () {
    const { json } = yield* root
    yield* withRegistry(
      Effect.gen(function* () {
        const entries = yield* (yield* Registry).entries
        yield* Console.log(json ? toJson(entries) : renderRegistry(entries))
      }),
    )
  }),
).pipe(
  Command.withDescription(
    "Worker → local checkout registry (derived from forge + wrangler configs)",
  ),
  Command.withSubcommands([sync, list]),
)
