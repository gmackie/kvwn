import { Context, Effect, Layer, Schema } from "effect"
import type { CloudflareApiError } from "../errors.ts"
import { CloudflareApi } from "./api.ts"

// ── Wire schemas (Cloudflare shapes) ────────────────────────────────

const ScriptWire = Schema.Struct({
  id: Schema.String,
  created_on: Schema.String,
  modified_on: Schema.String,
  compatibility_date: Schema.optional(Schema.NullOr(Schema.String)),
  compatibility_flags: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
  handlers: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
  has_assets: Schema.optional(Schema.Boolean),
  has_modules: Schema.optional(Schema.Boolean),
  last_deployed_from: Schema.optional(Schema.NullOr(Schema.String)),
  logpush: Schema.optional(Schema.Boolean),
  tail_consumers: Schema.optional(
    Schema.NullOr(Schema.Array(Schema.Struct({ service: Schema.String }))),
  ),
  usage_model: Schema.optional(Schema.NullOr(Schema.String)),
})

const ObservabilityWire = Schema.Struct({
  enabled: Schema.optional(Schema.Boolean),
  head_sampling_rate: Schema.optional(Schema.NullOr(Schema.Number)),
  logs: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        enabled: Schema.optional(Schema.Boolean),
        head_sampling_rate: Schema.optional(Schema.NullOr(Schema.Number)),
        invocation_logs: Schema.optional(Schema.Boolean),
      }),
    ),
  ),
})

const SettingsWire = Schema.Struct({
  compatibility_date: Schema.optional(Schema.NullOr(Schema.String)),
  compatibility_flags: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
  usage_model: Schema.optional(Schema.NullOr(Schema.String)),
  logpush: Schema.optional(Schema.Boolean),
  tail_consumers: Schema.optional(
    Schema.NullOr(Schema.Array(Schema.Struct({ service: Schema.String }))),
  ),
  bindings: Schema.optional(
    Schema.NullOr(Schema.Array(Schema.Record(Schema.String, Schema.Unknown))),
  ),
  observability: Schema.optional(Schema.NullOr(ObservabilityWire)),
  placement: Schema.optional(Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown))),
  annotations: Schema.optional(Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown))),
})

const DeploymentsWire = Schema.Struct({
  deployments: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      source: Schema.optional(Schema.String),
      strategy: Schema.optional(Schema.String),
      author_email: Schema.optional(Schema.String),
      annotations: Schema.optional(Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown))),
      versions: Schema.Array(
        Schema.Struct({ version_id: Schema.String, percentage: Schema.Number }),
      ),
      created_on: Schema.String,
    }),
  ),
})

const VersionsWire = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      number: Schema.Number,
      metadata: Schema.Struct({
        created_on: Schema.String,
        source: Schema.optional(Schema.String),
        author_id: Schema.optional(Schema.String),
        author_email: Schema.optional(Schema.String),
        has_preview: Schema.optional(Schema.Boolean),
      }),
      annotations: Schema.optional(Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown))),
    }),
  ),
})

// ── Domain model ────────────────────────────────────────────────────

export interface WorkerSummary {
  readonly name: string
  readonly createdOn: string
  readonly modifiedOn: string
  readonly compatibilityDate: string | undefined
  readonly compatibilityFlags: ReadonlyArray<string>
  readonly handlers: ReadonlyArray<string>
  readonly hasAssets: boolean
  readonly lastDeployedFrom: string | undefined
  readonly logpush: boolean
  readonly tailConsumers: ReadonlyArray<string>
}

/** A binding with secrets reduced to `{ name, type }`. Other bindings keep their metadata. */
export type Binding = { readonly name: string; readonly type: string } & Record<string, unknown>

export interface ObservabilitySettings {
  readonly enabled: boolean
  readonly headSamplingRate: number | undefined
}

export interface WorkerSettings {
  readonly compatibilityDate: string | undefined
  readonly compatibilityFlags: ReadonlyArray<string>
  readonly usageModel: string | undefined
  readonly logpush: boolean
  readonly tailConsumers: ReadonlyArray<string>
  readonly bindings: ReadonlyArray<Binding>
  readonly observability: ObservabilitySettings
  readonly placement: Record<string, unknown>
  readonly annotations: Record<string, unknown>
}

export interface Deployment {
  readonly id: string
  readonly source: string | undefined
  readonly strategy: string | undefined
  readonly authorEmail: string | undefined
  readonly triggeredBy: string | undefined
  readonly createdOn: string
  readonly versions: ReadonlyArray<{ readonly versionId: string; readonly percentage: number }>
}

export interface Version {
  readonly id: string
  readonly number: number
  readonly createdOn: string
  readonly source: string | undefined
  readonly authorEmail: string | undefined
  readonly hasPreview: boolean
  readonly triggeredBy: string | undefined
  readonly message: string | undefined
  readonly tag: string | undefined
}

export interface WorkersShape {
  readonly list: Effect.Effect<ReadonlyArray<WorkerSummary>, CloudflareApiError>
  readonly settings: (name: string) => Effect.Effect<WorkerSettings, CloudflareApiError>
  readonly deployments: (
    name: string,
  ) => Effect.Effect<ReadonlyArray<Deployment>, CloudflareApiError>
  readonly versions: (name: string) => Effect.Effect<ReadonlyArray<Version>, CloudflareApiError>
}

export class Workers extends Context.Service<Workers, WorkersShape>()("kvwn/Workers") {}

const SECRET_TYPES = new Set(["secret_text", "secret_key", "secrets_store_secret"])

export const normalizeBinding = (raw: Record<string, unknown>): Binding => {
  const name = String(raw.name ?? "")
  const type = String(raw.type ?? "unknown")
  if (SECRET_TYPES.has(type)) return { name, type }
  const { name: _n, type: _t, ...rest } = raw
  return { name, type, ...rest }
}

const str = (s: string | null | undefined) => (s === null ? undefined : s)
const annotation = (a: Record<string, unknown> | null | undefined, key: string) => {
  const v = a?.[key]
  return typeof v === "string" ? v : undefined
}

export const layerWorkers = Layer.effect(
  Workers,
  Effect.gen(function* () {
    const api = yield* CloudflareApi

    const list = api.get("/workers/scripts", Schema.Array(ScriptWire)).pipe(
      Effect.map((scripts) =>
        scripts.map(
          (s): WorkerSummary => ({
            name: s.id,
            createdOn: s.created_on,
            modifiedOn: s.modified_on,
            compatibilityDate: str(s.compatibility_date),
            compatibilityFlags: s.compatibility_flags ?? [],
            handlers: s.handlers ?? [],
            hasAssets: s.has_assets ?? false,
            lastDeployedFrom: str(s.last_deployed_from),
            logpush: s.logpush ?? false,
            tailConsumers: (s.tail_consumers ?? []).map((t) => t.service),
          }),
        ),
      ),
    )

    const settings = (name: string) =>
      api.get(`/workers/scripts/${encodeURIComponent(name)}/settings`, SettingsWire).pipe(
        Effect.map(
          (s): WorkerSettings => ({
            compatibilityDate: str(s.compatibility_date),
            compatibilityFlags: s.compatibility_flags ?? [],
            usageModel: str(s.usage_model),
            logpush: s.logpush ?? false,
            tailConsumers: (s.tail_consumers ?? []).map((t) => t.service),
            bindings: (s.bindings ?? []).map(normalizeBinding),
            observability: {
              enabled:
                (s.observability?.enabled ?? false) && s.observability?.logs?.enabled !== false,
              headSamplingRate: s.observability?.head_sampling_rate ?? undefined,
            },
            placement: s.placement ?? {},
            annotations: s.annotations ?? {},
          }),
        ),
      )

    const deployments = (name: string) =>
      api.get(`/workers/scripts/${encodeURIComponent(name)}/deployments`, DeploymentsWire).pipe(
        Effect.map((d) =>
          d.deployments.map(
            (x): Deployment => ({
              id: x.id,
              source: x.source,
              strategy: x.strategy,
              authorEmail: x.author_email,
              triggeredBy: annotation(x.annotations, "workers/triggered_by"),
              createdOn: x.created_on,
              versions: x.versions.map((v) => ({
                versionId: v.version_id,
                percentage: v.percentage,
              })),
            }),
          ),
        ),
      )

    const versions = (name: string) =>
      api.get(`/workers/scripts/${encodeURIComponent(name)}/versions`, VersionsWire).pipe(
        Effect.map((v) =>
          v.items.map(
            (x): Version => ({
              id: x.id,
              number: x.number,
              createdOn: x.metadata.created_on,
              source: x.metadata.source,
              authorEmail: x.metadata.author_email || undefined,
              hasPreview: x.metadata.has_preview ?? false,
              triggeredBy: annotation(x.annotations, "workers/triggered_by"),
              message: annotation(x.annotations, "workers/message"),
              tag: annotation(x.annotations, "workers/tag"),
            }),
          ),
        ),
      )

    return { list, settings, deployments, versions }
  }),
)
