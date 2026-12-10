/**
 * `kvwn monitor` — the live screen.
 *
 * This command owns the services and the refresh cadence; `@kvwn/tui` owns the terminal. Only the
 * `run` subpath is imported, and only dynamically: nothing React- or Ink-shaped crosses into this
 * package (it does not depend on either), and no other command pays their startup cost.
 *
 * The services are built once, inside a scope, and every refresh runs against that. Rebuilding the
 * layer per tick would re-resolve the account — an extra request every few seconds.
 */
import { DEFAULT_WINDOW_MS, parseSinceEffect, Tail } from "@kvwn/core"
import { Cause, Console, Effect, Fiber, Layer, Option, Stream } from "effect"
import { Command } from "effect/cli"
import { root } from "../root.ts"
import { apiLayer } from "../runtime.ts"
import { renderTailEvent } from "./logs.ts"
import { monitorFlags } from "./monitor-flags.ts"

/** The queue and D1 services on top of the Cloudflare layers the rest of the CLI already builds. */
/** The runtime's layer already carries Queues, D1 and Analytics. */
const monitorLayer = apiLayer

const PANES = ["workers", "queues", "d1"] as const
type PaneName = (typeof PANES)[number]
const paneFrom = (s: string | undefined): PaneName | undefined => PANES.find((p) => p === s)

/** Maps are not JSON; `--json` flattens them so the output is usable. */
const replacer = (_key: string, value: unknown) =>
  value instanceof Map ? Object.fromEntries(value) : value

export interface MonitorOptions {
  readonly refresh: number
  readonly since: Option.Option<string>
  readonly pane: Option.Option<string>
  readonly once: boolean
  readonly json: boolean
  readonly account: Option.Option<string>
}

/** The monitor itself; `kvwn monitor` and bare `kvwn` both end up here. */
export const runMonitorCommand = ({ refresh, since, pane, once, json, account }: MonitorOptions) =>
  Effect.gen(function* () {
    const accountId = Option.getOrUndefined(account)

    const span = Option.isSome(since)
      ? yield* parseSinceEffect(since.value, undefined).pipe(Effect.map((w) => w.to - w.from))
      : DEFAULT_WINDOW_MS
    const refreshMs = Math.max(1000, refresh * 1000)
    const initialPane = paneFrom(Option.getOrUndefined(pane))
    const accountLabel = accountId ?? "default"

    const interactive = !once && !json && process.stdout.isTTY === true

    // The data and text paths need no terminal library and run under Node. Only the interactive
    // screen loads OpenTUI, whose native library needs Bun — so that import is deferred until it
    // is actually wanted, and its failure is explained rather than thrown.
    const { snapshot, windowEndingNow } = yield* Effect.promise(() => import("@kvwn/tui/snapshot"))
    const { detail } = yield* Effect.promise(() => import("@kvwn/tui/detail"))
    const { renderText } = yield* Effect.promise(() => import("@kvwn/tui/text"))
    const screen = interactive
      ? yield* Effect.promise(() =>
          import("@kvwn/tui/run").then(
            (run) => ({ ok: true as const, run }),
            (cause: unknown) => ({ ok: false as const, cause: String(cause) }),
          ),
        )
      : undefined
    if (screen && !screen.ok) {
      const runtime =
        screen.cause.includes(".tsx") ||
        screen.cause.includes("file extension") ||
        screen.cause.includes("FFI")
      yield* Console.error(
        runtime
          ? "kvwn: the live screen needs Bun (OpenTUI has no Node build yet).\n  fix: run it with `bun kvwn`, or `kvwn --once` for a single frame"
          : `kvwn: could not load the monitor UI: ${screen.cause}`,
      )
      process.exitCode = 1
      return
    }

    yield* Effect.scoped(
      Effect.gen(function* () {
        // One build of the services, reused by every refresh.
        const services = yield* Layer.build(monitorLayer(accountId))
        const fetchOne = Effect.provideContext(snapshot(windowEndingNow(span)), services)

        const first = yield* fetchOne
        const latest = { current: first }

        /**
         * A live tail for the worker whose detail is open. Lines arrive already rendered — the
         * same renderer `logs --follow` uses — so the UI package never learns invocation shapes.
         *
         * Worth knowing: the tail endpoint answers on the wrangler login, so this keeps working on
         * a credential that cannot read Workers Observability. When a worker's error groups come
         * back unavailable, the tail underneath them still streams.
         */
        const startTail = (
          worker: string,
          sink: { line: (text: string) => void; failed: (message: string) => void },
        ) => {
          const fiber = Effect.runFork(
            Effect.provideContext(
              Effect.gen(function* () {
                const tail = yield* Tail
                yield* tail
                  .open(worker)
                  .pipe(
                    Stream.runForEach((event) =>
                      Effect.sync(() => sink.line(renderTailEvent(event, false))),
                    ),
                  )
              }).pipe(
                // catchCause, not a tagged catch: a dead websocket can surface as a defect, and a
                // background fiber that dies silently would leave the panel claiming it is live.
                Effect.catchCause((cause) =>
                  Effect.sync(() =>
                    sink.failed(Cause.pretty(cause).split("\n")[0] ?? "the tail ended"),
                  ),
                ),
              ),
              services,
            ),
          )
          return {
            stop: () => {
              Effect.runPromise(Fiber.interrupt(fiber)).catch(() => {})
            },
          }
        }

        if (!interactive) {
          if (json) {
            yield* Console.log(JSON.stringify(first, replacer, 2))
            return
          }
          yield* Console.log(
            renderText({ snapshot: first, account: accountLabel, refreshMs, pane: initialPane }),
          )
          return
        }
        if (!screen?.ok) return

        yield* Effect.promise(() =>
          screen.run.runMonitor({
            initial: first,
            fetch: () =>
              Effect.runPromise(fetchOne).then((snap) => {
                latest.current = snap
                return snap
              }),
            account: accountLabel,
            refreshMs,
            pane: initialPane,
            // Enter: one or two requests for that row, against the same built services.
            fetchDetail: (pane, row) =>
              Effect.runPromise(
                Effect.provideContext(detail(pane, row.key, latest.current), services),
              ),
            startTail,
          }),
        )
      }),
    )
  })

export const monitor = Command.make("monitor", monitorFlags, ({ refresh, since, pane, once }) =>
  Effect.gen(function* () {
    const { json, account } = yield* root
    yield* runMonitorCommand({ refresh, since, pane, once, json, account })
  }),
).pipe(Command.withDescription("Live view of workers, queues and D1 across the account"))
