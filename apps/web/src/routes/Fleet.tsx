import { Badge, Empty, LayerCard, Text } from "@cloudflare/kumo"
import { StackIcon } from "@phosphor-icons/react"
import { useQuery } from "@tanstack/react-query"
import { FleetTable } from "../components/FleetTable.tsx"
import { ErrorState, Loading } from "../components/PageState.tsx"
import { TelemetryUnavailableBanner } from "../components/TelemetryErrorState.tsx"
import { api, queryKeys } from "../lib/api.ts"

export const FleetPage = () => {
  const q = useQuery({ queryKey: queryKeys.workers, queryFn: api.workers })
  return (
    <div className="flex flex-col gap-5">
      <div className="flex items-end justify-between">
        <div className="flex flex-col gap-1">
          <div className="flex items-center gap-2">
            <Text variant="heading" size="lg" as="h1">
              Workers
            </Text>
            {q.data ? <Badge variant="secondary">{q.data.rows.length}</Badge> : null}
          </div>
          <Text variant="secondary" size="sm">
            Every script in the account, worst error rate first.
          </Text>
        </div>
      </div>
      {q.data && q.data.telemetry !== "ok" ? <TelemetryUnavailableBanner /> : null}
      {q.isPending ? (
        <Loading label="Listing workers" />
      ) : q.isError ? (
        <ErrorState title="Could not list workers" error={q.error} onRetry={() => q.refetch()} />
      ) : q.data.rows.length === 0 ? (
        <LayerCard>
          <Empty
            icon={<StackIcon size={48} className="text-kumo-inactive" />}
            title="No workers in this account"
            description="Deploy one and it will show up here."
            commandLine="wrangler deploy"
          />
        </LayerCard>
      ) : (
        <FleetTable rows={q.data.rows} />
      )}
    </div>
  )
}
