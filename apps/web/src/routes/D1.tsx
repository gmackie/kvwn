import { Badge, Banner, Empty, LayerCard, Text } from "@cloudflare/kumo"
import { DatabaseIcon, WarningIcon } from "@phosphor-icons/react"
import { useQuery } from "@tanstack/react-query"
import { D1Table } from "../components/D1Table.tsx"
import { ErrorState, Loading } from "../components/PageState.tsx"
import { api, queryKeys } from "../lib/api.ts"

export const D1Page = () => {
  const q = useQuery({ queryKey: queryKeys.d1, queryFn: api.d1 })
  const problems = q.data?.rows.filter((r) => r.severity === "bad").length ?? 0
  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-col gap-1">
        <div className="flex items-center gap-2">
          <Text variant="heading" size="lg" as="h1">
            D1 databases
          </Text>
          {q.data ? <Badge variant="secondary">{q.data.rows.length}</Badge> : null}
          {problems > 0 ? <Badge variant="error">{problems} need attention</Badge> : null}
        </div>
        <Text variant="secondary" size="sm">
          Ranked by rows read per query — the signature of a missing index, and the main driver of
          D1 cost. Last hour.
        </Text>
      </div>
      {q.data && q.data.stats !== "ok" ? (
        <Banner
          variant="alert"
          icon={<WarningIcon weight="fill" />}
          title="Query statistics could not be read"
          description="The databases and their sizes are listed; query volume and latency are missing."
        />
      ) : null}
      {q.isPending ? (
        <Loading label="Listing databases" />
      ) : q.isError ? (
        <ErrorState title="Could not list databases" error={q.error} onRetry={() => q.refetch()} />
      ) : q.data.rows.length === 0 ? (
        <LayerCard>
          <Empty
            icon={<DatabaseIcon size={48} className="text-kumo-inactive" />}
            title="No D1 databases in this account"
            description="Create one and it will show up here."
            commandLine="wrangler d1 create <name>"
          />
        </LayerCard>
      ) : (
        <D1Table rows={q.data.rows} />
      )}
    </div>
  )
}
