import { Banner, Button, Empty, LayerCard, Switch, Text, Tooltip } from "@cloudflare/kumo"
import type { Invocation } from "@kvwn/core/api/schema"
import { ListMagnifyingGlassIcon, WarningIcon } from "@phosphor-icons/react"
import { useVirtualizer } from "@tanstack/react-virtual"
import { useRef } from "react"
import { clockTime, formatMs } from "../lib/format.ts"
import { OutcomeBadge, StatusText } from "./Badges.tsx"

export interface InvocationListProps {
  readonly invocations: ReadonlyArray<Invocation>
  readonly warnings?: ReadonlyArray<string> | undefined
  readonly hasMore: boolean
  readonly loadingMore: boolean
  readonly onLoadMore: () => void
  readonly onSelect: (invocation: Invocation) => void
  readonly selectedId?: string | undefined
  /** Live tail toggle state; when undefined the toggle is hidden. */
  readonly live?: boolean | undefined
  readonly onLiveChange?: ((live: boolean) => void) | undefined
  readonly liveStatus?: "idle" | "connecting" | "open" | "error" | "failed" | undefined
  readonly liveError?: string | undefined
}

const ROW_HEIGHT = 40

/** What the invocation did: `GET /api/x`, `cron <expr>`, `queue orders`, … */
export const triggerLabel = (inv: Invocation): string => {
  const t = inv.trigger
  switch (t.type) {
    case "fetch":
      return `${t.method ?? "?"} ${t.path ?? t.url ?? ""}`.trim()
    case "scheduled":
      return `cron ${t.cron ?? ""}`.trim()
    case "queue":
      return `queue ${t.queue ?? ""}`.trim()
    case "rpc":
      return `rpc ${t.rpcMethod ?? ""}`.trim()
    default:
      return t.type
  }
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`

const Row = ({
  inv,
  selected,
  onSelect,
}: {
  inv: Invocation
  selected: boolean
  onSelect: (inv: Invocation) => void
}) => (
  <button
    type="button"
    aria-label={`Invocation ${inv.requestId}`}
    aria-current={selected ? "true" : undefined}
    onClick={() => onSelect(inv)}
    className={`grid h-10 w-full grid-cols-[6.5rem_7.5rem_3rem_minmax(0,1fr)_4.5rem_8rem] items-center gap-3 border-b border-kumo-hairline px-3 text-left text-sm hover:bg-kumo-elevated ${
      selected ? "bg-kumo-elevated" : ""
    }`}
  >
    <span className="font-mono text-xs text-kumo-subtle tabular-nums">
      {clockTime(inv.timestamp)}
    </span>
    <span>
      <OutcomeBadge outcome={inv.outcome} />
    </span>
    <StatusText status={inv.status} />
    <span className="truncate font-mono text-xs" title={inv.trigger.url}>
      {triggerLabel(inv)}
    </span>
    <span className="text-right font-mono text-xs tabular-nums">{formatMs(inv.durationMs)}</span>
    <span className="text-right text-xs text-kumo-subtle">
      {plural(inv.logs.length, "log")}
      {inv.exceptions.length > 0 ? (
        <span className="ml-1 text-kumo-danger">{plural(inv.exceptions.length, "exception")}</span>
      ) : null}
    </span>
  </button>
)

export const InvocationList = ({
  invocations,
  warnings,
  hasMore,
  loadingMore,
  onLoadMore,
  onSelect,
  selectedId,
  live = false,
  onLiveChange,
  liveStatus = "idle",
  liveError,
}: InvocationListProps) => {
  const parentRef = useRef<HTMLDivElement>(null)
  const virtualizer = useVirtualizer({
    count: invocations.length,
    getScrollElement: () => parentRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 10,
  })

  return (
    <div className="flex flex-col gap-3">
      {warnings && warnings.length > 0 ? (
        <Banner
          variant="alert"
          size="sm"
          icon={<WarningIcon weight="fill" />}
          title="Partial results"
          description={warnings.join(" · ")}
        />
      ) : null}
      <div className="flex items-center justify-between">
        <Text variant="secondary" size="sm">
          {invocations.length} invocation{invocations.length === 1 ? "" : "s"}
          {hasMore ? " (more available)" : ""}
        </Text>
        <div className="flex items-center gap-3">
          {live ? (
            <Text variant="secondary" size="sm">
              {liveStatus === "open"
                ? "streaming"
                : liveStatus === "connecting"
                  ? "connecting…"
                  : liveStatus === "error"
                    ? (liveError ?? "connection error")
                    : liveStatus === "failed"
                      ? `stopped: ${liveError ?? "tail failed"}`
                      : ""}
            </Text>
          ) : null}
          <Tooltip
            content={
              live
                ? "Stop streaming live invocations"
                : "Stream invocations as they happen (uses the tail API)"
            }
            render={<span />}
          >
            <Switch
              size="sm"
              label="Live"
              checked={live}
              onCheckedChange={(checked) => onLiveChange?.(checked)}
            />
          </Tooltip>
        </div>
      </div>
      {invocations.length === 0 ? (
        <LayerCard>
          <Empty
            size="sm"
            icon={<ListMagnifyingGlassIcon size={32} className="text-kumo-inactive" />}
            title="No invocations in this window"
            description="Widen the time range or relax the filters."
          />
        </LayerCard>
      ) : (
        <LayerCard className="p-0">
          <div
            className="grid grid-cols-[6.5rem_7.5rem_3rem_minmax(0,1fr)_4.5rem_8rem] gap-3 border-b border-kumo-hairline px-3 py-2 text-xs font-medium text-kumo-subtle"
            aria-hidden
          >
            <span>Time</span>
            <span>Outcome</span>
            <span>Status</span>
            <span>Trigger</span>
            <span className="text-right">Duration</span>
            <span className="text-right">Logs</span>
          </div>
          <div ref={parentRef} className="max-h-[60vh] overflow-auto">
            <div style={{ height: virtualizer.getTotalSize(), position: "relative" }}>
              {virtualizer.getVirtualItems().map((item) => {
                const inv = invocations[item.index]!
                return (
                  <div
                    key={inv.requestId}
                    style={{
                      position: "absolute",
                      top: 0,
                      left: 0,
                      width: "100%",
                      height: item.size,
                      transform: `translateY(${item.start}px)`,
                    }}
                  >
                    <Row inv={inv} selected={inv.requestId === selectedId} onSelect={onSelect} />
                  </div>
                )
              })}
            </div>
          </div>
          {hasMore ? (
            <div className="flex justify-center border-t border-kumo-hairline p-2">
              <Button size="sm" variant="secondary" loading={loadingMore} onClick={onLoadMore}>
                Load more
              </Button>
            </div>
          ) : null}
        </LayerCard>
      )}
    </div>
  )
}
