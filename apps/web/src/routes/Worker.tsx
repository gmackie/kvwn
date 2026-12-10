import { Badge, Breadcrumbs, Button, Tabs, Text } from "@cloudflare/kumo"
import type { Invocation } from "@kvwn/core/api/schema"
import { PackageIcon } from "@phosphor-icons/react"
import { useInfiniteQuery, useQuery } from "@tanstack/react-query"
import { useMemo, useState } from "react"
import { useNavigate, useParams, useSearchParams } from "react-router"
import { BundleDialog } from "../components/BundleDialog.tsx"
import { ConfigPanel } from "../components/ConfigPanel.tsx"
import { DeploysList } from "../components/DeploysList.tsx"
import { ErrorGroups } from "../components/ErrorGroups.tsx"
import { InvocationDrawer } from "../components/InvocationDrawer.tsx"
import { InvocationFilterBar } from "../components/InvocationFilterBar.tsx"
import { InvocationList } from "../components/InvocationList.tsx"
import { ErrorState, Loading } from "../components/PageState.tsx"
import { TelemetryErrorState } from "../components/TelemetryErrorState.tsx"
import { api, queryKeys } from "../lib/api.ts"
import {
  errorsQuery,
  filtersFromSearch,
  filtersToQuery,
  filtersToSearch,
  type InvocationFilters,
} from "../lib/filters.ts"
import { absoluteTime, relativeTime, shortId } from "../lib/format.ts"
import { useLiveTail } from "../lib/live.ts"

const TABS = ["invocations", "errors", "deploys", "config"] as const
type Tab = (typeof TABS)[number]
const isTab = (t: string | undefined): t is Tab => TABS.includes(t as Tab)

const PAGE_SIZE = 50
const TOP_ERRORS = 10

/** Filter state lives in the URL so a view can be shared and survives tab switches. */
const useFilters = (): [InvocationFilters, (next: InvocationFilters) => void] => {
  const [params, setParams] = useSearchParams()
  const filters = useMemo(() => filtersFromSearch(params), [params])
  return [filters, (next) => setParams(filtersToSearch(next), { replace: true })]
}

export const WorkerPage = () => {
  const { name = "", tab } = useParams()
  const navigate = useNavigate()
  const active: Tab = isTab(tab) ? tab : "invocations"
  const [filters, setFilters] = useFilters()
  const [selected, setSelected] = useState<Invocation | undefined>(undefined)
  const [bundleOpen, setBundleOpen] = useState(false)
  const [live, setLive] = useState(false)
  const tail = useLiveTail(name, live && active === "invocations")

  const q = useQuery({ queryKey: queryKeys.worker(name), queryFn: () => api.worker(name) })

  const invocationParams = useMemo(() => filtersToQuery(filters, PAGE_SIZE), [filters])
  const invocations = useInfiniteQuery({
    queryKey: queryKeys.invocations(name, invocationParams),
    queryFn: ({ pageParam }) =>
      api.invocations(name, { ...invocationParams, cursor: pageParam || undefined }),
    initialPageParam: "",
    getNextPageParam: (last) => last.nextCursor ?? null,
    enabled: active === "invocations" || bundleOpen,
    retry: false,
  })

  const errorParams = useMemo(() => errorsQuery(filters, TOP_ERRORS), [filters])
  const errors = useQuery({
    queryKey: queryKeys.errors(name, errorParams),
    queryFn: () => api.errors(name, errorParams),
    enabled: active === "errors" || bundleOpen,
    retry: false,
  })

  const current = q.data?.deployments[0]
  const currentVersion = current?.versions[0]?.versionId
  const obs = q.data?.settings.observability.enabled

  const rows = useMemo(() => {
    const historical = invocations.data?.pages.flatMap((p) => p.invocations) ?? []
    if (!live || tail.invocations.length === 0) return historical
    const seen = new Set(tail.invocations.map((i) => i.requestId))
    return [...tail.invocations, ...historical.filter((i) => !seen.has(i.requestId))]
  }, [invocations.data, live, tail.invocations])
  const warnings = useMemo(
    () => invocations.data?.pages.flatMap((p) => p.warnings ?? []) ?? [],
    [invocations.data],
  )

  const preview = {
    invocations: invocations.data ? rows.length : undefined,
    errorGroups: errors.data?.length,
  }

  return (
    <div className="flex flex-col gap-5">
      <Breadcrumbs>
        <Breadcrumbs.Link href="/">Fleet</Breadcrumbs.Link>
        <Breadcrumbs.Separator />
        <Breadcrumbs.Current>{name}</Breadcrumbs.Current>
      </Breadcrumbs>

      <div className="flex items-start justify-between gap-4">
        <div className="flex flex-col gap-2">
          <Text variant="heading" size="lg" as="h1">
            <span className="font-mono">{name}</span>
          </Text>
          {q.data ? (
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant="outline">
                <span className="font-mono" title={currentVersion}>
                  {currentVersion ? `version ${shortId(currentVersion)}` : "no deployment"}
                </span>
              </Badge>
              {current ? (
                <Text
                  variant="secondary"
                  size="sm"
                  as="span"
                  title={absoluteTime(current.createdOn)}
                >
                  deployed {relativeTime(current.createdOn)}
                </Text>
              ) : null}
              <Badge variant="outline">
                <span className="font-mono">compat {q.data.settings.compatibilityDate ?? "-"}</span>
              </Badge>
              {obs ? (
                <Badge variant="success" appearance="dot">
                  observability on
                </Badge>
              ) : (
                <Badge variant="warning" appearance="dot">
                  observability off
                </Badge>
              )}
            </div>
          ) : null}
        </div>
        <Button
          variant="primary"
          size="sm"
          icon={<PackageIcon />}
          disabled={q.isPending || !obs}
          title={obs === false ? "Enable observability to build a bundle" : undefined}
          onClick={() => setBundleOpen(true)}
        >
          Bundle
        </Button>
      </div>

      <Tabs
        variant="underline"
        value={active}
        onValueChange={(v) =>
          navigate({
            pathname: `/workers/${encodeURIComponent(name)}/${v}`,
            search: filtersToSearch(filters).toString(),
          })
        }
        tabs={[
          { value: "invocations", label: "Invocations" },
          { value: "errors", label: "Errors" },
          { value: "deploys", label: "Deploys" },
          { value: "config", label: "Config" },
        ]}
      />

      {q.isPending ? (
        <Loading label={`Loading ${name}`} />
      ) : q.isError ? (
        <ErrorState title={`Could not load ${name}`} error={q.error} onRetry={() => q.refetch()} />
      ) : active === "deploys" ? (
        <DeploysList deployments={q.data.deployments} versions={q.data.versions} />
      ) : active === "config" ? (
        <ConfigPanel settings={q.data.settings} />
      ) : active === "errors" ? (
        <div className="flex flex-col gap-4">
          <InvocationFilterBar filters={filters} onChange={setFilters} />
          {errors.isPending ? (
            <Loading label="Grouping errors" />
          ) : errors.isError ? (
            <TelemetryErrorState
              worker={name}
              error={errors.error}
              onRetry={() => errors.refetch()}
            />
          ) : (
            <ErrorGroups groups={errors.data} onSelect={setSelected} />
          )}
        </div>
      ) : (
        <div className="flex flex-col gap-4">
          <InvocationFilterBar filters={filters} onChange={setFilters} />
          {invocations.isPending ? (
            <Loading label="Querying invocations" />
          ) : invocations.isError ? (
            <TelemetryErrorState
              worker={name}
              error={invocations.error}
              onRetry={() => invocations.refetch()}
            />
          ) : (
            <InvocationList
              invocations={rows}
              warnings={warnings}
              hasMore={invocations.hasNextPage}
              loadingMore={invocations.isFetchingNextPage}
              onLoadMore={() => invocations.fetchNextPage()}
              onSelect={setSelected}
              selectedId={selected?.requestId}
              live={live}
              onLiveChange={setLive}
              liveStatus={tail.status}
              liveError={tail.error}
            />
          )}
        </div>
      )}

      <InvocationDrawer
        worker={name}
        invocation={selected}
        onClose={() => setSelected(undefined)}
      />
      <BundleDialog
        worker={name}
        open={bundleOpen}
        onOpenChange={setBundleOpen}
        filters={filters}
        preview={preview}
      />
    </div>
  )
}
