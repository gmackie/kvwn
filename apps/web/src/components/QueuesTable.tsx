import { Badge, Text } from "@cloudflare/kumo"
import type { QueueRow } from "@kvwn/core/api/schema"
import { compact, duration, relativeTime } from "../lib/format.ts"
import { type Column, ResourceTable } from "./ResourceTable.tsx"
import { SeverityBadge } from "./SeverityBadge.tsx"

const Num = ({ value }: { value: number | undefined }) => (
  <span className={value === undefined ? "text-kumo-subtle" : undefined}>{compact(value)}</span>
)

const columns = (now: Date): ReadonlyArray<Column<QueueRow>> => [
  {
    header: "Name",
    cell: (q) => (
      <div className="flex flex-col">
        <span className="font-medium">{q.name}</span>
        {q.reason ? (
          <Text variant="secondary" size="xs">
            {q.reason}
          </Text>
        ) : null}
      </div>
    ),
  },
  { header: "Status", cell: (q) => <SeverityBadge severity={q.severity} reason={q.reason} /> },
  { header: "Backlog", align: "right", cell: (q) => <Num value={q.backlog} /> },
  {
    header: "Oldest waiting",
    cell: (q) =>
      q.oldestMessageAt ? (
        <span>{relativeTime(q.oldestMessageAt, now)}</span>
      ) : (
        <span className="text-kumo-subtle">-</span>
      ),
  },
  {
    header: "Lag",
    align: "right",
    cell: (q) => (
      <span className={q.lagMs === undefined ? "text-kumo-subtle" : undefined}>
        {duration(q.lagMs)}
      </span>
    ),
  },
  { header: "Written", align: "right", cell: (q) => <Num value={q.writes} /> },
  { header: "Acked", align: "right", cell: (q) => <Num value={q.deletes} /> },
  { header: "DLQ", align: "right", cell: (q) => <Num value={q.dlq} /> },
  {
    header: "Consumers",
    cell: (q) =>
      q.consumers.length === 0 ? (
        // No consumer is normal for a dead-letter queue drained by hand; it is only a problem
        // when messages are actually waiting, which is what the status column already says.
        <Badge variant={(q.backlog ?? 0) > 0 ? "error" : "neutral"}>none</Badge>
      ) : (
        <span className="flex flex-wrap gap-1">
          {q.consumers.map((c) => (
            <Badge key={c} variant="outline">
              {c}
            </Badge>
          ))}
        </span>
      ),
  },
]

export const QueuesTable = ({
  rows,
  now,
}: {
  rows: ReadonlyArray<QueueRow>
  /** Injectable clock for stable relative times in tests. */
  now?: Date
}) => (
  <ResourceTable
    rows={rows}
    columns={columns(now ?? new Date())}
    noun="queues"
    rowKey={(q) => q.id}
  />
)
