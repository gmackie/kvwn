/**
 * The detail panel: one row, in depth, shown in place of the three panes until Esc.
 */
import type { ReactNode } from "react"
import type { DetailResult } from "../detail.ts"
import { ago, bytes, count, duration, percent } from "../format.ts"
import type { PaneFailure } from "../snapshot.ts"
import { fgProp, palette } from "../theme.ts"
import type { TailView } from "../views.ts"

export type { DetailSelection } from "../views.ts"

import type { DetailSelection } from "../views.ts"

const Line = ({ label, value }: { label: string; value: string }): ReactNode => (
  <text height={1} wrapMode="none">
    <span fg={palette.dim}>{`  ${label.padEnd(14)}`}</span>
    <span>{value}</span>
  </text>
)

const Failure = ({ what, failure }: { what: string; failure: PaneFailure }): ReactNode => (
  <box flexDirection="column">
    <text
      fg={palette.bad}
      height={1}
      wrapMode="none"
    >{`  ${what} unavailable: ${failure.message}`}</text>
    <text fg={palette.dim} height={1} wrapMode="none">{`  fix: ${failure.fix}`}</text>
  </box>
)

/**
 * The live tail, under a worker's detail. Its lines come from the host already rendered, so this
 * package never learns how to format an invocation.
 */
const TailSection = ({ tail, max }: { tail: TailView; max: number }): ReactNode => {
  const status =
    tail.status === "live"
      ? "streaming — t to stop"
      : tail.status === "starting"
        ? "connecting…"
        : tail.status === "failed"
          ? "failed"
          : "stopped"
  const shown = Math.min(tail.lines.length, Math.max(1, max))
  const first = tail.lines.length - shown
  // Sequence numbers, not positions: the visible window shifts on every new line, so a
  // position-based key would change for every row each time one arrives.
  const lines = tail.lines
    .slice(first)
    .map((text, offset) => ({ seq: (tail.dropped ?? 0) + first + offset, text }))
  return (
    <box flexDirection="column" flexGrow={1}>
      <text height={1} wrapMode="none">
        <b>{"  live tail  "}</b>
        <span fg={palette.dim}>{status}</span>
      </text>
      {tail.error ? (
        <text fg={palette.bad} height={1} wrapMode="none">{`  ${tail.error}`}</text>
      ) : null}
      {lines.length === 0 && tail.status === "live" ? (
        <text fg={palette.dim} height={1}>
          {"  waiting for the next invocation…"}
        </text>
      ) : null}
      {lines.map((line) => (
        <text
          key={line.seq}
          height={1}
          wrapMode="none"
          {...fgProp(line.text.includes("!!") ? palette.bad : undefined)}
        >
          {`  ${line.text}`}
        </text>
      ))}
    </box>
  )
}

export const DetailView = ({
  selection,
  result,
  now,
  tail,
  maxTailLines = 12,
}: {
  selection: DetailSelection
  result: DetailResult | undefined
  now: number
  tail?: TailView | undefined
  maxTailLines?: number | undefined
}): ReactNode => {
  const kind = selection.pane === "d1" ? "D1 database" : selection.pane.slice(0, -1)
  const frame = {
    border: true as const,
    borderStyle: "rounded" as const,
    title: `${selection.name} · ${kind}`,
    titleColor: palette.accent,
    borderColor: palette.accent,
    flexDirection: "column" as const,
    width: "100%" as const,
    flexGrow: 1,
  }
  const title = null

  if (!result || result.status === "loading") {
    return (
      <box {...frame}>
        {title}
        <text fg={palette.dim}>{"  loading…"}</text>
      </box>
    )
  }
  if (result.status === "failed") {
    return (
      <box {...frame}>
        {title}
        <Failure what="detail" failure={result.failure} />
      </box>
    )
  }

  const d = result.data
  if (d.kind === "worker") {
    const rate = d.stat && d.stat.requests > 0 ? d.stat.errors / d.stat.requests : undefined
    return (
      <box {...frame}>
        {title}
        <Line
          label="requests"
          value={`${count(d.stat?.requests)} in window, ${count(d.stat?.errors)} failed (${percent(rate)}), p99 ${duration(d.stat?.p99Ms)}`}
        />
        {d.settings ? (
          <box flexDirection="column">
            <Line
              label="compat"
              value={`${d.settings.compatibilityDate ?? "-"} ${d.settings.compatibilityFlags.join(",")}`.trim()}
            />
            <Line
              label="observability"
              value={
                d.settings.observability.enabled
                  ? `on (sampling ${d.settings.observability.headSamplingRate ?? 1})`
                  : "off — logs and errors will be empty"
              }
            />
            <Line
              label="bindings"
              value={
                d.settings.bindings.length
                  ? d.settings.bindings.map((b) => `${b.name}:${b.type}`).join("  ")
                  : "none"
              }
            />
          </box>
        ) : d.settingsFailure ? (
          <Failure what="settings" failure={d.settingsFailure} />
        ) : null}
        <text height={1}> </text>
        <text height={1}>
          <b>{"  errors in window"}</b>
        </text>
        {d.errors ? (
          d.errors.length === 0 ? (
            <text fg={palette.dim}>{"  none"}</text>
          ) : (
            d.errors.map((g) => (
              <text key={g.message} height={1} wrapMode="none">
                <span fg={palette.bad}>{`  ${String(g.count).padStart(5)}× `}</span>
                <span>{g.message}</span>
                <span fg={palette.dim}>{`  last ${ago(Date.parse(g.lastSeen), now)} ago`}</span>
              </text>
            ))
          )
        ) : d.errorsFailure ? (
          <Failure what="errors" failure={d.errorsFailure} />
        ) : null}
        {tail ? <TailSection tail={tail} max={maxTailLines} /> : null}
      </box>
    )
  }

  if (d.kind === "queue") {
    const q = d.queue
    return (
      <box {...frame}>
        {title}
        {d.backlog ? (
          <Line
            label="backlog now"
            value={`${count(d.backlog.count)} messages, ${bytes(d.backlog.bytes)}${d.backlog.oldestMessageMs ? `, oldest waiting ${ago(d.backlog.oldestMessageMs, now)}` : ""}`}
          />
        ) : d.backlogFailure ? (
          <Failure what="backlog" failure={d.backlogFailure} />
        ) : null}
        <Line
          label="in window"
          value={`${count(d.stat?.writes)} written, ${count(d.stat?.reads)} read, ${count(d.stat?.deletes)} acked, ${count(d.stat?.dlq)} dead-lettered`}
        />
        <Line
          label="lag"
          value={`${duration(d.stat?.lagMs)} mean, retries ${count(d.stat?.retries)}`}
        />
        <Line
          label="producers"
          value={q.producers.length ? q.producers.join(", ") : `${q.producerCount} (unnamed)`}
        />
        {q.consumers.length === 0 ? (
          <Line label="consumers" value="NONE — nothing drains this queue" />
        ) : (
          q.consumers.map((c, i) => (
            <Line
              key={c.consumerId ?? String(i)}
              label={i === 0 ? "consumers" : ""}
              value={`${c.script ?? c.type ?? "?"}  batch ${c.batchSize ?? "-"}  concurrency ${c.maxConcurrency ?? "auto"}  retries ${c.maxRetries ?? "-"}  wait ${duration(c.maxWaitTimeMs)}`}
            />
          ))
        )}
        <Line
          label="retention"
          value={q.retentionPeriod ? duration(q.retentionPeriod * 1000) : "-"}
        />
      </box>
    )
  }

  const db = d.database
  const s = d.stat
  const queries = s ? s.readQueries + s.writeQueries : 0
  return (
    <box {...frame}>
      {title}
      <Line
        label="queries"
        value={`${count(s?.readQueries)} reads, ${count(s?.writeQueries)} writes in window`}
      />
      <Line
        label="rows"
        value={`${count(s?.rowsRead)} read, ${count(s?.rowsWritten)} written — ${count(queries ? (s?.rowsRead ?? 0) / queries : undefined)} rows read per query`}
      />
      <Line label="latency" value={`p90 ${duration(s?.p90Ms)}`} />
      <Line label="size" value={bytes(s?.sizeBytes ?? db.fileSize)} />
      <Line
        label="created"
        value={db.createdAt ? `${ago(Date.parse(db.createdAt), now)} ago` : "-"}
      />
      <Line label="id" value={db.id} />
    </box>
  )
}
