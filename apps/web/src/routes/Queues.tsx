import { Badge, Banner, Empty, LayerCard, Text } from "@cloudflare/kumo"
import { QueueIcon, WarningIcon } from "@phosphor-icons/react"
import { useQuery } from "@tanstack/react-query"
import { ErrorState, Loading } from "../components/PageState.tsx"
import { QueuesTable } from "../components/QueuesTable.tsx"
import { api, queryKeys } from "../lib/api.ts"

export const QueuesPage = () => {
  const q = useQuery({ queryKey: queryKeys.queues, queryFn: api.queues })
  const problems = q.data?.rows.filter((r) => r.severity === "bad").length ?? 0
  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-col gap-1">
        <div className="flex items-center gap-2">
          <Text variant="heading" size="lg" as="h1">
            Queues
          </Text>
          {q.data ? <Badge variant="secondary">{q.data.rows.length}</Badge> : null}
          {problems > 0 ? <Badge variant="error">{problems} need attention</Badge> : null}
        </div>
        <Text variant="secondary" size="sm">
          Exact backlog for every queue, with the last hour's throughput and lag. Worst first.
        </Text>
      </div>
      {q.data && q.data.stats !== "ok" ? (
        <Banner
          variant="alert"
          icon={<WarningIcon weight="fill" />}
          title="Throughput and lag could not be read"
          description="Backlogs and consumers below are still exact; only the last-hour rates are missing."
        />
      ) : null}
      {q.isPending ? (
        <Loading label="Listing queues" />
      ) : q.isError ? (
        <ErrorState title="Could not list queues" error={q.error} onRetry={() => q.refetch()} />
      ) : q.data.rows.length === 0 ? (
        <LayerCard>
          <Empty
            icon={<QueueIcon size={48} className="text-kumo-inactive" />}
            title="No queues in this account"
            description="Create one and it will show up here."
            commandLine="wrangler queues create <name>"
          />
        </LayerCard>
      ) : (
        <QueuesTable rows={q.data.rows} />
      )}
    </div>
  )
}
