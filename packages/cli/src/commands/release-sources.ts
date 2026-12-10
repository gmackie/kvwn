import type { StationApi } from "@kvwn/core"

const minute = 60_000
const hour = 60 * minute
export const releaseHistoryMinutes = 7 * 24 * 60
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)

export type PreflightBinding = {
  app: string
  platform: "ios" | "android"
  profile: string
  bundleId: string
  includeStore?: boolean
}
export type ImportedChange = Pick<StationApi.ReleaseChange, "externalId" | "kind" | "release" | "occurredAt">

const identifier = (value: unknown): value is string =>
  typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,149}$/.test(value)
const date = (value: unknown) => typeof value === "string" ? Date.parse(value) : NaN

function forgeGraphChanges(payload: unknown): ImportedChange[] {
  const rows = Array.isArray(payload) ? payload : isRecord(payload) ? payload.deployments : null
  if (!Array.isArray(rows)) throw new Error("Invalid ForgeGraph deployment history")
  const changes: ImportedChange[] = []
  for (const item of rows as unknown[]) {
    if (!isRecord(item) || !identifier(item.id) || typeof item.commitSha !== "string" ||
      !/^[a-f0-9]{40}$/i.test(item.commitSha) ||
      (item.status !== "active" && item.status !== "completed" && item.status !== "rolled_back")) continue
    const deployedAt = date(item.deployedAt ?? (item.status === "active" ? item.completedAt : null))
    if (!Number.isFinite(deployedAt)) continue
    changes.push({
      externalId: item.id, kind: "deploy", release: item.commitSha,
      occurredAt: deployedAt,
    })
    if (item.historyStatus === "rolled_back") {
      changes.push({
        externalId: `${item.id}.rollback`, kind: "rollback", release: item.commitSha,
        occurredAt: date(item.rolledBackAt),
      })
    }
  }
  return changes
}

const completedBuilds = new Set(["built", "completed", "finished", "succeeded", "uploaded"])

function preflightChanges(payload: unknown, source: PreflightBinding): ImportedChange[] {
  if (!identifier(source.bundleId)) throw new Error("Invalid Preflight bundle ID")
  const data = isRecord(payload) && isRecord(payload.data) ? payload.data : payload
  const result = isRecord(data) && isRecord(data.releaseStatus) ? data.releaseStatus : data
  if (!isRecord(result) || !isRecord(result.app) || result.app.id !== source.app ||
    !Array.isArray(result.latestBuilds) || !Array.isArray(result.submissions)) {
    throw new Error("Invalid Preflight release response")
  }
  const builds = new Map<string, ImportedChange>()
  for (const item of result.latestBuilds as unknown[]) {
    if (!isRecord(item) || !identifier(item.id) || item.platform !== source.platform || item.profile !== source.profile ||
      typeof item.status !== "string" || !completedBuilds.has(item.status) ||
      !identifier(item.version) || !identifier(item.buildNumber)) continue
    const release = `${source.bundleId}@${item.version}+${item.buildNumber}`
    if (release.length > 200) continue
    builds.set(item.id, { externalId: item.id, kind: "build", release, occurredAt: date(item.completedAt) })
  }
  const changes = [...builds.values()]
  for (const item of result.submissions as unknown[]) {
    if (!isRecord(item) || !identifier(item.id) || item.status !== "released") continue
    if (item.platform !== undefined && item.platform !== source.platform) continue
    const build = identifier(item.buildId) ? builds.get(item.buildId) : undefined
    if (build) {
      changes.push({
        externalId: item.id, kind: "store", release: build.release,
        occurredAt: date(item.releasedAt ?? item.submittedAt),
      })
    } else if (source.includeStore && !item.buildId && identifier(item.version)) {
      // Preflight can publish an App Store release without exposing a matching build ID.
      changes.push({
        externalId: item.id, kind: "store", release: `${source.bundleId}@${item.version}`,
        occurredAt: date(item.releasedAt ?? item.submittedAt),
      })
    }
  }
  return changes
}

export function readReleaseChanges(
  payload: unknown,
  source: "forgegraph" | PreflightBinding,
  now: number,
  lookbackMinutes = releaseHistoryMinutes,
) {
  const changes = source === "forgegraph" ? forgeGraphChanges(payload) : preflightChanges(payload, source)
  return changes.filter(({ occurredAt }) => occurredAt >= now - lookbackMinutes * minute && occurredAt <= now + hour)
    .sort((a, b) => a.occurredAt - b.occurredAt)
}
