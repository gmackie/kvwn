/**
 * The frame both resource tables share: a name filter, a count, an empty state, and rows sorted
 * worst-first. Each table only supplies its columns.
 */
import { Empty, Input, LayerCard, Table, Text } from "@cloudflare/kumo"
import type { Severity } from "@kvwn/core/api/schema"
import { MagnifyingGlassIcon } from "@phosphor-icons/react"
import { type ReactNode, useMemo, useState } from "react"
import { filterByName, sortBySeverity } from "../lib/severity.ts"

export interface Column<T> {
  readonly header: string
  readonly align?: "right" | undefined
  readonly cell: (row: T) => ReactNode
}

export interface ResourceTableProps<T> {
  readonly rows: ReadonlyArray<T>
  readonly columns: ReadonlyArray<Column<T>>
  readonly noun: string
  readonly rowKey: (row: T) => string
}

export const ResourceTable = <T extends { readonly severity: Severity; readonly name: string }>({
  rows,
  columns,
  noun,
  rowKey,
}: ResourceTableProps<T>) => {
  const [query, setQuery] = useState("")
  const visible = useMemo(() => sortBySeverity(filterByName(rows, query)), [rows, query])
  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-center justify-between gap-4">
        <div className="w-80">
          <Input
            size="sm"
            placeholder="Filter by name"
            aria-label={`Filter ${noun} by name`}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
        <Text variant="secondary" size="sm">
          {visible.length} of {rows.length} {noun}
        </Text>
      </div>
      {visible.length === 0 ? (
        <LayerCard>
          <Empty
            size="sm"
            icon={<MagnifyingGlassIcon size={32} className="text-kumo-inactive" />}
            title={`No ${noun} match`}
            description={`Nothing named like "${query.trim()}".`}
          />
        </LayerCard>
      ) : (
        <LayerCard className="p-0">
          <Table>
            <Table.Header>
              <Table.Row>
                {columns.map((c) => (
                  <Table.Head
                    key={c.header}
                    className={`whitespace-nowrap ${c.align === "right" ? "text-right" : ""}`}
                  >
                    {c.header}
                  </Table.Head>
                ))}
              </Table.Row>
            </Table.Header>
            <Table.Body>
              {visible.map((row) => (
                <Table.Row key={rowKey(row)}>
                  {columns.map((c) => (
                    <Table.Cell
                      key={c.header}
                      className={c.align === "right" ? "text-right tabular-nums" : ""}
                    >
                      {c.cell(row)}
                    </Table.Cell>
                  ))}
                </Table.Row>
              ))}
            </Table.Body>
          </Table>
        </LayerCard>
      )}
    </div>
  )
}
