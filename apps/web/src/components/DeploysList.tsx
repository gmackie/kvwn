import { Badge, Empty, LayerCard, Text } from "@cloudflare/kumo"
import type { Deployment, Version } from "@kvwn/core/api/schema"
import { RocketLaunchIcon } from "@phosphor-icons/react"
import { absoluteTime, relativeTime, shortId } from "../lib/format.ts"

export interface DeploysListProps {
  readonly deployments: ReadonlyArray<Deployment>
  readonly versions: ReadonlyArray<Version>
  readonly now?: Date
}

const triggerVariant = (t: string | undefined) =>
  t === "rollback" ? "warning" : t === "upload" ? "info" : "neutral"

export const DeploysList = ({ deployments, versions, now }: DeploysListProps) => {
  const clock = now ?? new Date()
  const byId = new Map(versions.map((v) => [v.id, v]))
  if (deployments.length === 0) {
    return (
      <LayerCard>
        <Empty
          size="sm"
          icon={<RocketLaunchIcon size={32} className="text-kumo-inactive" />}
          title="No deployments yet"
          commandLine="wrangler deploy"
        />
      </LayerCard>
    )
  }
  return (
    <LayerCard className="p-0">
      <ol className="divide-y divide-kumo-hairline">
        {deployments.map((d, i) => (
          <li key={d.id} className="flex items-start gap-4 px-4 py-3">
            <div className="flex w-24 shrink-0 flex-col pt-0.5">
              <span title={absoluteTime(d.createdOn)} className="text-sm">
                {relativeTime(d.createdOn, clock)}
              </span>
              {i === 0 ? (
                <Badge variant="success" appearance="dot" className="mt-1 w-fit">
                  current
                </Badge>
              ) : null}
            </div>
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <div className="flex flex-wrap items-center gap-2">
                {d.versions.map((v) => {
                  const ver = byId.get(v.versionId)
                  return (
                    <span key={v.versionId} className="flex items-center gap-1">
                      <Badge variant="outline">
                        {ver ? `v${ver.number}` : shortId(v.versionId)}
                      </Badge>
                      <Text variant="mono-secondary" title={v.versionId}>
                        {shortId(v.versionId)}
                      </Text>
                      <Text variant="secondary" size="sm" as="span">
                        {v.percentage}%
                      </Text>
                    </span>
                  )
                })}
                {d.triggeredBy ? (
                  <Badge variant={triggerVariant(d.triggeredBy)}>{d.triggeredBy}</Badge>
                ) : null}
                {d.strategy && d.strategy !== "percentage" ? (
                  <Badge variant="neutral">{d.strategy}</Badge>
                ) : null}
              </div>
              <Text variant="secondary" size="sm">
                {d.authorEmail ?? "unknown author"}
                {d.source ? ` · ${d.source}` : ""}
                {d.versions.map((v) => byId.get(v.versionId)?.message).filter(Boolean).length
                  ? ` · ${d.versions
                      .map((v) => byId.get(v.versionId)?.message)
                      .filter(Boolean)
                      .join(" ")}`
                  : ""}
              </Text>
            </div>
          </li>
        ))}
      </ol>
    </LayerCard>
  )
}
