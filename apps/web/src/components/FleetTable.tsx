import { Badge, Empty, Input, Link as KumoLink, LayerCard, Table, Text } from "@cloudflare/kumo"
import type { WorkerRow } from "@kvwn/core/api/schema"
import { MagnifyingGlassIcon } from "@phosphor-icons/react"
import { useMemo, useState } from "react"
import { Link } from "react-router"
import { filterFleet, sortFleet } from "../lib/fleet.ts"
import { absoluteTime, compact, relativeTime } from "../lib/format.ts"
import { ErrorRateBadge } from "./ErrorRateBadge.tsx"

export interface FleetTableProps {
  readonly rows: ReadonlyArray<WorkerRow>
  /** Injectable clock for stable relative times in tests. */
  readonly now?: Date
}

const Num = ({ value }: { value: number | undefined }) => (
  <span className={value === undefined ? "text-kumo-subtle" : "tabular-nums"}>
    {compact(value)}
  </span>
)

export const FleetTable = ({ rows, now }: FleetTableProps) => {
  const [query, setQuery] = useState("")
  const visible = useMemo(() => sortFleet(filterFleet(rows, query)), [rows, query])
  const clock = now ?? new Date()

  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-center justify-between gap-4">
        <div className="w-80">
          <Input
            size="sm"
            placeholder="Filter by name"
            aria-label="Filter workers by name"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
        <Text variant="secondary" size="sm">
          {visible.length} of {rows.length} workers
        </Text>
      </div>

      {visible.length === 0 ? (
        <LayerCard>
          <Empty
            size="sm"
            icon={<MagnifyingGlassIcon size={32} className="text-kumo-inactive" />}
            title="No workers match"
            description={`Nothing named like "${query.trim()}".`}
          />
        </LayerCard>
      ) : (
        <LayerCard className="p-0">
          <Table>
            <Table.Header>
              <Table.Row>
                <Table.Head>Name</Table.Head>
                <Table.Head className="whitespace-nowrap text-right">Requests 1h</Table.Head>
                <Table.Head className="whitespace-nowrap text-right">Errors 1h</Table.Head>
                <Table.Head>Error %</Table.Head>
                <Table.Head className="whitespace-nowrap">Compat date</Table.Head>
                <Table.Head>Handlers</Table.Head>
                <Table.Head className="whitespace-nowrap">Last deploy</Table.Head>
                <Table.Head>Assets</Table.Head>
              </Table.Row>
            </Table.Header>
            <Table.Body>
              {visible.map((w) => (
                <Table.Row key={w.name}>
                  <Table.Cell>
                    <KumoLink
                      variant="plain"
                      render={<Link to={`/workers/${encodeURIComponent(w.name)}`} />}
                    >
                      <span className="font-medium">{w.name}</span>
                    </KumoLink>
                  </Table.Cell>
                  <Table.Cell className="text-right">
                    <Num value={w.requests1h} />
                  </Table.Cell>
                  <Table.Cell className="text-right">
                    <Num value={w.errors1h} />
                  </Table.Cell>
                  <Table.Cell>
                    <ErrorRateBadge rate={w.errorRate} />
                  </Table.Cell>
                  <Table.Cell className="whitespace-nowrap">
                    <Text variant="mono-secondary">{w.compatibilityDate ?? "-"}</Text>
                  </Table.Cell>
                  <Table.Cell>
                    <span className="flex flex-wrap gap-1">
                      {w.handlers.length === 0 ? (
                        <span className="text-kumo-subtle">-</span>
                      ) : (
                        w.handlers.map((h) => (
                          <Badge key={h} variant="outline">
                            {h}
                          </Badge>
                        ))
                      )}
                    </span>
                  </Table.Cell>
                  <Table.Cell className="whitespace-nowrap">
                    <span title={absoluteTime(w.modifiedOn)}>
                      {relativeTime(w.modifiedOn, clock)}
                    </span>
                    {w.lastDeployedFrom ? (
                      <span className="ml-1 text-xs text-kumo-subtle">
                        via {w.lastDeployedFrom}
                      </span>
                    ) : null}
                  </Table.Cell>
                  <Table.Cell>
                    {w.hasAssets ? (
                      <Badge variant="blue">assets</Badge>
                    ) : (
                      <span className="text-kumo-subtle">-</span>
                    )}
                  </Table.Cell>
                </Table.Row>
              ))}
            </Table.Body>
          </Table>
        </LayerCard>
      )}
    </div>
  )
}
