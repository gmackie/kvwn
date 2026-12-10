/**
 * Typed `fetch` helpers for `/api/*`. Types come from the server's HttpApi definition; the Effect
 * client itself stays out of the browser bundle for now.
 */
import type {
  BundleRequest,
  BundleResult,
  D1List,
  ErrorGroup,
  InvocationsPage,
  QueueList,
  WorkerDetail,
  WorkerRow,
} from "@kvwn/core/api/schema"

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly body: unknown,
    message: string,
  ) {
    super(message)
    this.name = "ApiError"
  }

  /** `_tag` of the server's tagged error body, when there is one. */
  get tag(): string | undefined {
    const b = this.body
    return typeof b === "object" && b !== null && "_tag" in b ? String(b._tag) : undefined
  }

  /** A 502 whose credential lacks the scope for the upstream call. */
  get authRequired(): boolean {
    const b = this.body as { authRequired?: unknown } | null
    return this.tag === "UpstreamError" && b?.authRequired === true
  }

  /** The wrangler fix for a 409 `ObservabilityDisabledError`. */
  get hint(): string | undefined {
    const b = this.body as { hint?: unknown } | null
    return typeof b?.hint === "string" ? b.hint : undefined
  }
}

const describe = (status: number, body: unknown): string => {
  if (typeof body === "object" && body !== null) {
    const b = body as { _tag?: string; message?: string; name?: string; worker?: string }
    if (b._tag === "WorkerNotFoundError") return `Worker "${b.name}" was not found`
    if (b._tag === "ObservabilityDisabledError") return `Observability is disabled for ${b.worker}`
    if (b._tag === "UpstreamError") return `Cloudflare API: ${b.message ?? status}`
    if (b.message) return b.message
  }
  return `Request failed with status ${status}`
}

/** Fetch and return the response; throws `ApiError` for non-2xx. */
export const fetchApi = async (path: string, init?: RequestInit): Promise<Response> => {
  const headers = new Headers(init?.headers)
  if (!headers.has("accept")) headers.set("accept", "application/json")
  const res = await fetch(path, { ...init, headers })
  if (!res.ok) {
    let body: unknown
    try {
      body = await res.json()
    } catch {
      body = undefined
    }
    throw new ApiError(res.status, body, describe(res.status, body))
  }
  return res
}

export const fetchJson = async <T>(path: string, init?: RequestInit): Promise<T> =>
  (await (await fetchApi(path, init)).json()) as T

const postJson = <T>(path: string, body: unknown): Promise<T> =>
  fetchJson<T>(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  })

/** Query-string values for the invocations/errors endpoints; `undefined` and "" are omitted. */
export type QueryParams = Record<string, string | number | undefined>

const withQuery = (path: string, params: QueryParams): string => {
  const search = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== "") search.set(k, String(v))
  }
  const qs = search.toString()
  return qs ? `${path}?${qs}` : path
}

export type TelemetryAvailability = "ok" | "unavailable" | "error"

export interface FleetResponse {
  readonly rows: ReadonlyArray<WorkerRow>
  /** `unavailable` = the credential lacks Workers Observability: Read; `error` = query failed. */
  readonly telemetry: TelemetryAvailability
}

const worker = (name: string) => `/api/workers/${encodeURIComponent(name)}`

export const api = {
  workers: async (): Promise<FleetResponse> => {
    const res = await fetchApi("/api/workers")
    const header = res.headers.get("x-kvwn-telemetry")
    const telemetry: TelemetryAvailability =
      header === "unavailable" ? "unavailable" : header === null ? "ok" : "error"
    return { rows: (await res.json()) as ReadonlyArray<WorkerRow>, telemetry }
  },
  worker: (name: string) => fetchJson<WorkerDetail>(worker(name)),
  invocations: (name: string, params: QueryParams) =>
    fetchJson<InvocationsPage>(withQuery(`${worker(name)}/invocations`, params)),
  errors: (name: string, params: QueryParams) =>
    fetchJson<ReadonlyArray<ErrorGroup>>(withQuery(`${worker(name)}/errors`, params)),
  bundle: (name: string, body: BundleRequest) =>
    postJson<BundleResult>(`${worker(name)}/bundle`, body),
  queues: () => fetchJson<QueueList>("/api/queues"),
  d1: () => fetchJson<D1List>("/api/d1"),
}

export const queryKeys = {
  workers: ["workers"] as const,
  worker: (name: string) => ["workers", name] as const,
  invocations: (name: string, params: QueryParams) =>
    ["workers", name, "invocations", params] as const,
  errors: (name: string, params: QueryParams) => ["workers", name, "errors", params] as const,
  queues: ["queues"] as const,
  d1: ["d1"] as const,
}
