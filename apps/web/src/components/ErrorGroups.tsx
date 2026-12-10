import { Badge, Empty, LayerCard, Text } from "@cloudflare/kumo"
import type { ErrorGroup, Invocation } from "@kvwn/core/api/schema"
import { CheckCircleIcon } from "@phosphor-icons/react"
import { absoluteTime, formatMs, relativeTime } from "../lib/format.ts"
import { OutcomeBadge, StatusText } from "./Badges.tsx"
import { triggerLabel } from "./InvocationList.tsx"

export interface ErrorGroupsProps {
  readonly groups: ReadonlyArray<ErrorGroup>
  readonly onSelect: (invocation: Invocation) => void
  /** Injectable clock for stable relative times in tests. */
  readonly now?: Date
}

const firstLine = (s: string) => s.split("\n", 1)[0]?.trim() ?? s

/** The first resolved frame of the sample's first exception, else its first raw frame. */
const topFrame = (sample: Invocation | undefined) => {
  const frames = sample?.exceptions[0]?.frames ?? []
  return frames.find((f) => f.resolved) ?? frames[0]
}

const Seen = ({
  label,
  iso,
  approx,
  now,
}: {
  label: string
  iso: string
  approx: boolean
  now: Date
}) => (
  <span className="text-xs text-kumo-subtle" title={absoluteTime(iso)}>
    {label} {relativeTime(iso, now)}
    {approx ? <span className="ml-1 italic">(approx.)</span> : null}
  </span>
)

const Card = ({
  group,
  onSelect,
  now,
}: {
  group: ErrorGroup
  onSelect: ErrorGroupsProps["onSelect"]
  now: Date
}) => {
  const frame = topFrame(group.sample)
  const sample = group.sample
  return (
    <LayerCard className="flex flex-col gap-3">
      <div className="flex items-start justify-between gap-4">
        <Text variant="heading" as="h3">
          <span className="font-mono text-sm">{firstLine(group.message)}</span>
        </Text>
        <Badge variant="error">{String(group.count)}</Badge>
      </div>
      <div className="flex flex-wrap gap-4">
        <Seen label="first seen" iso={group.firstSeen} approx={!group.timesKnown} now={now} />
        <Seen label="last seen" iso={group.lastSeen} approx={!group.timesKnown} now={now} />
      </div>
      {frame ? (
        <div className="font-mono text-xs">
          {frame.resolved ? (
            <span title={frame.localFile}>
              {frame.fn ? <span className="text-kumo-subtle">{frame.fn} </span> : null}
              {frame.file}:{frame.line}
            </span>
          ) : (
            <span className="text-kumo-subtle">{frame.raw}</span>
          )}
        </div>
      ) : null}
      {sample ? (
        <button
          type="button"
          aria-label={`Sample invocation ${sample.requestId}`}
          onClick={() => onSelect(sample)}
          className="flex items-center gap-3 rounded-md border border-kumo-hairline px-3 py-2 text-left text-sm hover:bg-kumo-elevated"
        >
          <OutcomeBadge outcome={sample.outcome} />
          <StatusText status={sample.status} />
          <span className="truncate font-mono text-xs">{triggerLabel(sample)}</span>
          <span className="ml-auto font-mono text-xs text-kumo-subtle tabular-nums">
            {formatMs(sample.durationMs)}
          </span>
          <span className="text-xs text-kumo-subtle">
            {sample.logs.length} logs · {sample.exceptions.length} exc
          </span>
        </button>
      ) : (
        <Text variant="secondary" size="xs">
          No sample invocation was found in the window.
        </Text>
      )}
    </LayerCard>
  )
}

export const ErrorGroups = ({ groups, onSelect, now }: ErrorGroupsProps) => {
  const clock = now ?? new Date()
  if (groups.length === 0) {
    return (
      <LayerCard>
        <Empty
          icon={<CheckCircleIcon size={48} className="text-kumo-inactive" />}
          title="No errors in this window"
          description="Nothing logged at error level. Widen the time range to look further back."
        />
      </LayerCard>
    )
  }
  return (
    <div className="flex flex-col gap-3">
      {groups.map((g) => (
        <Card key={g.message} group={g} onSelect={onSelect} now={clock} />
      ))}
    </div>
  )
}
