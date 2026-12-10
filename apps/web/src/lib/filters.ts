/**
 * Invocation filter state: lives in the URL (`?range=1h&status=5xx&path=/api/*`) so a view can be
 * shared, and maps onto the `/api/workers/:name/invocations` query string and the bundle body.
 */
import type { BundleRequest, Invocation, StatusFilter } from "@kvwn/core/api/schema"
import type { QueryParams } from "./api.ts"

export const RANGE_PRESETS = ["15m", "1h", "6h", "24h"] as const
export type RangePreset = (typeof RANGE_PRESETS)[number]
export type Range = RangePreset | "custom"

export const STATUS_OPTIONS = [
  "any",
  "error",
  "2xx",
  "4xx",
  "5xx",
] as const satisfies ReadonlyArray<StatusFilter>

export interface InvocationFilters {
  readonly range: Range
  /** ISO timestamps; only used when `range === "custom"`. */
  readonly since: string
  readonly until: string
  readonly status: StatusFilter
  readonly path: string
  readonly search: string
  readonly requestId: string
}

export const DEFAULT_FILTERS: InvocationFilters = {
  range: "1h",
  since: "",
  until: "",
  status: "any",
  path: "",
  search: "",
  requestId: "",
}

const isRange = (v: string | null): v is Range =>
  v === "custom" || (RANGE_PRESETS as ReadonlyArray<string>).includes(v ?? "")
const isStatus = (v: string | null): v is StatusFilter =>
  (STATUS_OPTIONS as ReadonlyArray<string>).includes(v ?? "")

export const filtersFromSearch = (params: URLSearchParams): InvocationFilters => {
  const range = params.get("range")
  const status = params.get("status")
  return {
    range: isRange(range) ? range : DEFAULT_FILTERS.range,
    since: params.get("since") ?? "",
    until: params.get("until") ?? "",
    status: isStatus(status) ? status : DEFAULT_FILTERS.status,
    path: params.get("path") ?? "",
    search: params.get("search") ?? "",
    requestId: params.get("requestId") ?? "",
  }
}

/** Only non-default fields are written so the URL stays short. */
export const filtersToSearch = (f: InvocationFilters): URLSearchParams => {
  const out = new URLSearchParams()
  for (const key of Object.keys(DEFAULT_FILTERS) as Array<keyof InvocationFilters>) {
    if (f[key] !== DEFAULT_FILTERS[key]) out.set(key, f[key])
  }
  return out
}

/** The `since`/`until` pair the API expects (duration or ISO). */
export const windowOf = (f: InvocationFilters): { since?: string; until?: string } =>
  f.range === "custom"
    ? { ...(f.since ? { since: f.since } : {}), ...(f.until ? { until: f.until } : {}) }
    : { since: f.range }

/** Query string for `GET /invocations`; empty strings and `status=any` are dropped by `api`. */
export const filtersToQuery = (f: InvocationFilters, limit?: number): QueryParams => ({
  ...windowOf(f),
  status: f.status === "any" ? undefined : f.status,
  path: f.path.trim() || undefined,
  search: f.search.trim() || undefined,
  requestId: f.requestId.trim() || undefined,
  limit,
})

/** Query string for `GET /errors`: the time window plus `top`. */
export const errorsQuery = (f: InvocationFilters, top?: number): QueryParams => ({
  ...windowOf(f),
  top,
})

/** Body for `POST /bundle`. */
export const bundleRequest = (
  f: InvocationFilters,
  extra: { limit?: number; top?: number } = {},
): BundleRequest => ({
  ...windowOf(f),
  ...(f.status !== "any" ? { status: f.status } : {}),
  ...(f.path.trim() ? { path: f.path.trim() } : {}),
  ...(f.search.trim() ? { search: f.search.trim() } : {}),
  ...(f.requestId.trim() ? { requestId: f.requestId.trim() } : {}),
  ...(extra.limit !== undefined ? { limit: extra.limit } : {}),
  ...(extra.top !== undefined ? { top: extra.top } : {}),
})

const PAD_MS = 60_000

/** `kvwn logs <worker> --since <iso> --until <iso> --request-id <id>` pinned around one invocation. */
export const cliFilter = (worker: string, inv: Invocation): string => {
  const t = Date.parse(inv.timestamp)
  const since = new Date(t - PAD_MS).toISOString()
  const until = new Date(t + PAD_MS).toISOString()
  return `kvwn logs ${worker} --since ${since} --until ${until} --request-id ${inv.requestId}`
}
