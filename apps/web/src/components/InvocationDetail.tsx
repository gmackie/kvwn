import { Badge, ClipboardText, Text } from "@cloudflare/kumo"
import type { ExceptionInfo, Invocation, StackFrame } from "@kvwn/core/api/schema"
import { cliFilter } from "../lib/filters.ts"
import { absoluteTime, clockTime, formatArg, formatMs, shortId } from "../lib/format.ts"
import { LevelBadge, OutcomeBadge, StatusText } from "./Badges.tsx"
import { triggerLabel } from "./InvocationList.tsx"

/** React keys for items that may repeat: `${base}` plus an occurrence counter. */
const keyed = <T,>(items: ReadonlyArray<T>, base: (t: T) => string) => {
  const seen = new Map<string, number>()
  return items.map((item) => {
    const b = base(item)
    const n = seen.get(b) ?? 0
    seen.set(b, n + 1)
    return { key: n === 0 ? b : `${b}#${n}`, item }
  })
}

export interface InvocationDetailProps {
  readonly worker: string
  readonly invocation: Invocation
}

const Section = ({ title, children }: { title: string; children: React.ReactNode }) => (
  <section className="flex flex-col gap-2">
    <Text variant="heading" as="h3">
      {title}
    </Text>
    {children}
  </section>
)

const Meta = ({ label, children }: { label: string; children: React.ReactNode }) => (
  <div className="flex flex-col gap-0.5">
    <span className="text-xs text-kumo-subtle">{label}</span>
    <span className="font-mono text-sm break-all">{children}</span>
  </div>
)

/** Wall vs CPU as two stacked bars on one scale (the larger of the two fills the width). */
export const TimingBar = ({ wall, cpu }: { wall: number | undefined; cpu: number | undefined }) => {
  const max = Math.max(wall ?? 0, cpu ?? 0)
  const width = (v: number | undefined) => (v === undefined || max === 0 ? 0 : (v / max) * 100)
  const row = (label: string, value: number | undefined, tone: string) => (
    <figure
      aria-label={`${label} time ${formatMs(value)}`}
      className="m-0 grid grid-cols-[3rem_minmax(0,1fr)_4.5rem] items-center gap-2 text-xs"
    >
      <span className="text-kumo-subtle">{label}</span>
      <div className="h-2 overflow-hidden rounded-sm bg-kumo-tint">
        <div className={`h-full ${tone}`} style={{ width: `${width(value)}%` }} />
      </div>
      <span className="text-right font-mono tabular-nums">{formatMs(value)}</span>
    </figure>
  )
  return (
    <div className="flex flex-col gap-1">
      {row("Wall", wall, "bg-kumo-brand")}
      {row("CPU", cpu, "bg-kumo-warning")}
    </div>
  )
}

const Frame = ({ frame }: { frame: StackFrame }) => (
  <li aria-label="Frame" className="flex flex-col gap-1">
    {frame.resolved ? (
      <span className="font-mono text-xs">
        <span className="text-kumo-subtle">{frame.fn ? `${frame.fn} ` : ""}</span>
        <span title={frame.localFile}>
          {frame.file}:{frame.line}
          {frame.column !== undefined ? `:${frame.column}` : ""}
        </span>
        <Badge variant="outline" className="ml-2">
          resolved
        </Badge>
      </span>
    ) : (
      <span className="font-mono text-xs text-kumo-subtle">{frame.raw}</span>
    )}
    {frame.snippet ? (
      <pre className="overflow-x-auto rounded-md border border-kumo-hairline bg-kumo-recessed p-2 text-xs leading-5">
        {frame.snippet.lines.map((line, i) => {
          const n = frame.snippet!.startLine + i
          const hit = n === frame.snippet!.targetLine
          return (
            <div key={n} className={hit ? "bg-kumo-danger-tint" : undefined}>
              <span className="mr-3 inline-block w-8 select-none text-right text-kumo-subtle">
                {n}
              </span>
              {line}
            </div>
          )
        })}
      </pre>
    ) : null}
  </li>
)

const Exception = ({ ex }: { ex: ExceptionInfo }) => (
  <div className="flex flex-col gap-2 rounded-md border border-kumo-hairline p-3">
    <Text variant="error" as="p">
      <span className="font-mono">
        {ex.name}: {ex.message}
      </span>
    </Text>
    {ex.frames.length > 0 ? (
      <ol className="flex flex-col gap-2">
        {keyed(ex.frames, (f) => f.raw).map(({ key, item }) => (
          <Frame key={key} frame={item} />
        ))}
      </ol>
    ) : ex.stack ? (
      <pre className="overflow-x-auto text-xs text-kumo-subtle">{ex.stack}</pre>
    ) : (
      <Text variant="secondary" size="xs">
        No stack trace was captured.
      </Text>
    )}
  </div>
)

export const InvocationDetail = ({ worker, invocation: inv }: InvocationDetailProps) => (
  <div className="flex flex-col gap-6">
    <div className="flex flex-wrap items-center gap-2">
      <OutcomeBadge outcome={inv.outcome} />
      <StatusText status={inv.status} />
      <span className="font-mono text-sm">{triggerLabel(inv)}</span>
      {inv.source === "tail" ? <Badge variant="blue">live</Badge> : null}
    </div>

    <div className="grid grid-cols-2 gap-x-6 gap-y-3 md:grid-cols-3">
      <Meta label="Request id">{inv.requestId}</Meta>
      <Meta label="Time">
        <span title={inv.timestamp}>
          {clockTime(inv.timestamp)} · {absoluteTime(inv.timestamp)}
        </span>
      </Meta>
      <Meta label="Worker">{inv.worker}</Meta>
      <Meta label="Version">
        <span title={inv.versionId}>
          {inv.versionId ? `version ${shortId(inv.versionId)}` : "-"}
        </span>
      </Meta>
      <Meta label="Colo">{inv.colo ?? "-"}</Meta>
      <Meta label="Trigger">{inv.trigger.type}</Meta>
      {inv.trigger.url ? (
        <div className="col-span-2 md:col-span-3">
          <Meta label="URL">{inv.trigger.url}</Meta>
        </div>
      ) : null}
    </div>

    <Section title="Timing">
      <TimingBar wall={inv.wallTimeMs ?? inv.durationMs} cpu={inv.cpuTimeMs} />
    </Section>

    <Section title={`Logs (${inv.logs.length})`}>
      {inv.logs.length === 0 ? (
        <Text variant="secondary" size="sm">
          No log lines were recorded for this invocation.
        </Text>
      ) : (
        <ol className="flex flex-col divide-y divide-kumo-hairline rounded-md border border-kumo-hairline">
          {keyed(inv.logs, (l) => `${l.timestamp}:${l.level}`).map(({ key, item: log }) => (
            <li
              key={key}
              aria-label="Log line"
              className="grid grid-cols-[6.5rem_4rem_minmax(0,1fr)] items-start gap-2 px-2 py-1.5 text-xs"
            >
              <span className="font-mono text-kumo-subtle tabular-nums">
                {clockTime(log.timestamp)}
              </span>
              <span>
                <LevelBadge level={log.level} />
              </span>
              <span className="whitespace-pre-wrap break-all font-mono">
                {log.message.map(formatArg).join(" ")}
              </span>
            </li>
          ))}
        </ol>
      )}
    </Section>

    {inv.exceptions.length > 0 ? (
      <Section title={`Exceptions (${inv.exceptions.length})`}>
        <div className="flex flex-col gap-3">
          {keyed(inv.exceptions, (e) => `${e.name}:${e.message}`).map(({ key, item }) => (
            <Exception key={key} ex={item} />
          ))}
        </div>
      </Section>
    ) : null}

    <Section title="Copy as CLI filter">
      <ClipboardText size="sm" text={cliFilter(worker, inv)} className="font-mono" />
    </Section>
  </div>
)
