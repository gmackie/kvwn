import { Text } from "@cloudflare/kumo"
import type { D1Row } from "@kvwn/core/api/schema"
import { bytes, compact, duration } from "../lib/format.ts"
import { type Column, ResourceTable } from "./ResourceTable.tsx"
import { SeverityBadge } from "./SeverityBadge.tsx"

const Num = ({ value }: { value: number | undefined }) => (
  <span className={value === undefined ? "text-kumo-subtle" : undefined}>{compact(value)}</span>
)

const columns: ReadonlyArray<Column<D1Row>> = [
  {
    header: "Name",
    cell: (d) => (
      <div className="flex flex-col">
        <span className="font-medium">{d.name}</span>
        {d.reason ? (
          <Text variant="secondary" size="xs">
            {d.reason}
          </Text>
        ) : null}
      </div>
    ),
  },
  { header: "Status", cell: (d) => <SeverityBadge severity={d.severity} reason={d.reason} /> },
  { header: "Reads", align: "right", cell: (d) => <Num value={d.readQueries} /> },
  { header: "Writes", align: "right", cell: (d) => <Num value={d.writeQueries} /> },
  { header: "Rows read", align: "right", cell: (d) => <Num value={d.rowsRead} /> },
  {
    header: "Rows / query",
    align: "right",
    cell: (d) => (
      <Num value={d.rowsPerQuery === undefined ? undefined : Math.round(d.rowsPerQuery)} />
    ),
  },
  {
    header: "P90",
    align: "right",
    cell: (d) => (
      <span className={d.p90Ms === undefined ? "text-kumo-subtle" : undefined}>
        {duration(d.p90Ms)}
      </span>
    ),
  },
  {
    header: "Size",
    align: "right",
    cell: (d) => (
      <span className={d.sizeBytes === undefined ? "text-kumo-subtle" : undefined}>
        {bytes(d.sizeBytes)}
      </span>
    ),
  },
]

export const D1Table = ({ rows }: { rows: ReadonlyArray<D1Row> }) => (
  <ResourceTable rows={rows} columns={columns} noun="databases" rowKey={(d) => d.id} />
)
