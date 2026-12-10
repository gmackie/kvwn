/**
 * Mounting the monitor. This is the only place OpenTUI is started, and the only entry point the
 * CLI needs for the interactive screen.
 *
 * Nothing React-shaped crosses this boundary: `runMonitor` returns a promise. The CLI package does
 * not depend on OpenTUI or React, so anything typed in their terms would not resolve there.
 *
 * Fetching is a callback rather than an Effect for the same reason: the refresh loop belongs to
 * whoever owns the services, and this file stays free of the effect system entirely.
 *
 * **The root is rendered exactly once.** Every later change — a new snapshot, a fetched detail, a
 * tail line, the clock — goes through the store below and reaches React as a state update.
 *
 * `--once` does not come here at all — see `text.ts`, which needs no terminal library and so runs
 * under Node as well. OpenTUI's native library needs Bun (or Node 26+).
 */
import { createCliRenderer } from "@opentui/core"
import { createRoot } from "@opentui/react"
import { type ReactNode, useSyncExternalStore } from "react"
import { type DetailResult, detailKey } from "./detail.ts"
import type { Pane } from "./keys.ts"
import { Monitor } from "./monitor.tsx"
import type { Row } from "./rows/row.ts"
import type { Snapshot } from "./snapshot.ts"
import type { TailView } from "./views.ts"

export interface RunMonitorOptions {
  readonly initial: Snapshot
  /** Fetch the next snapshot. Rejections are swallowed: the last good frame stays on screen. */
  readonly fetch: () => Promise<Snapshot>
  readonly account: string
  readonly refreshMs: number
  readonly pane?: Pane | undefined
  /** Fetch one row's detail; called when the user presses Enter. */
  readonly fetchDetail?: ((pane: Pane, row: Row) => Promise<DetailResult>) | undefined
  /** Open a live tail. Returns a handle whose `stop` ends the stream. */
  readonly startTail?: ((worker: string, sink: TailSink) => TailHandle) | undefined
}

export interface TailSink {
  /** One already-rendered line. The host owns invocation formatting. */
  readonly line: (text: string) => void
  readonly failed: (message: string) => void
}

export interface TailHandle {
  readonly stop: () => void
}

/** Lines kept in memory; the panel shows the last screenful of them. */
const TAIL_BUFFER = 400

/** Everything the screen renders from, replaced wholesale so `useSyncExternalStore` sees a change. */
interface HostView {
  readonly snapshot: Snapshot
  readonly refreshing: boolean
  readonly now: number
  readonly details: ReadonlyMap<string, DetailResult>
  readonly tail: TailView | undefined
}

/** Runs until the user quits. Resolves once the screen is torn down. */
export const runMonitor = async ({
  initial,
  fetch,
  account,
  refreshMs,
  pane,
  fetchDetail,
  startTail,
}: RunMonitorOptions): Promise<void> => {
  const details = new Map<string, DetailResult>()
  let view: HostView = {
    snapshot: initial,
    refreshing: false,
    now: Date.now(),
    details,
    tail: undefined,
  }
  const listeners = new Set<() => void>()
  const subscribe = (listener: () => void) => {
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  }
  const getView = () => view
  const publish = (patch: Partial<HostView> = {}) => {
    view = { ...view, ...patch, now: Date.now() }
    for (const listener of listeners) listener()
  }

  // A busy worker can emit faster than the terminal can usefully redraw, so bursts coalesce.
  let publishPending: ReturnType<typeof setTimeout> | undefined
  const publishSoon = () => {
    if (publishPending) return
    publishPending = setTimeout(() => {
      publishPending = undefined
      publish()
    }, 100)
  }

  let refreshing = false
  const tick = async (): Promise<void> => {
    if (refreshing) return
    refreshing = true
    publish({ refreshing: true })
    try {
      const next = await fetch()
      publish({ snapshot: next })
    } catch {
      // Keep the last good frame; the header's age tells the user it has gone stale.
    } finally {
      refreshing = false
      publish({ refreshing: false })
    }
  }

  const onSelect = (p: Pane, row: Row) => {
    if (!fetchDetail) return
    const key = detailKey(p, row.key)
    details.set(key, { status: "loading" })
    publish()
    fetchDetail(p, row)
      .then((result) => details.set(key, result))
      .catch((e: unknown) =>
        details.set(key, {
          status: "failed",
          failure: { message: String(e), fix: "refresh with r", authRequired: false },
        }),
      )
      .finally(() => publish())
  }

  let stopTail: (() => void) | undefined
  const onTail = (on: boolean, worker: string | undefined) => {
    stopTail?.()
    stopTail = undefined
    if (!on || !worker || !startTail) {
      publish({ tail: undefined })
      return
    }
    publish({ tail: { worker, status: "starting", lines: [] } })
    const handle = startTail(worker, {
      line: (text) => {
        const tail = view.tail
        if (tail?.worker !== worker) return
        const all = [...tail.lines, ...text.split("\n")]
        const evicted = Math.max(0, all.length - TAIL_BUFFER)
        view = {
          ...view,
          tail: {
            ...tail,
            status: "live",
            lines: all.slice(evicted),
            dropped: (tail.dropped ?? 0) + evicted,
          },
        }
        publishSoon()
      },
      failed: (message) => {
        const tail = view.tail
        if (tail?.worker !== worker) return
        publish({ tail: { ...tail, status: "failed", error: message } })
      },
    })
    stopTail = handle.stop
  }

  let finish: () => void = () => {}
  const done = new Promise<void>((resolve) => {
    finish = resolve
  })

  // Ctrl-C and `Q` both end here: the renderer's destroy hook is the single exit path, so the
  // terminal is restored whichever way the user leaves.
  const renderer = await createCliRenderer({
    exitOnCtrlC: true,
    screenMode: "alternate-screen",
    useMouse: true,
    onDestroy: () => finish(),
  })
  const root = createRoot(renderer)
  const onQuit = () => renderer.destroy()
  const onRefresh = () => {
    void tick()
  }

  const Host = (): ReactNode => {
    const v = useSyncExternalStore(subscribe, getView)
    return (
      <Monitor
        snapshot={v.snapshot}
        account={account}
        refreshMs={refreshMs}
        now={v.now}
        refreshing={v.refreshing}
        initialPane={pane}
        onRefresh={onRefresh}
        onSelect={onSelect}
        onQuit={onQuit}
        onTail={onTail}
        details={v.details}
        {...(v.tail ? { tail: v.tail } : {})}
      />
    )
  }

  root.render(<Host />)

  const timer = setInterval(() => {
    void tick()
  }, refreshMs)
  // The clock in the header should tick even when the data has not changed.
  const clock = setInterval(() => publish(), 1000)

  try {
    await done
  } finally {
    clearInterval(timer)
    clearInterval(clock)
    if (publishPending) clearTimeout(publishPending)
    // Nothing should keep streaming once the screen is gone.
    stopTail?.()
  }
}
