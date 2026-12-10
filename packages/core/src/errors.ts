import { Schema } from "effect"

/** Could not obtain a usable Cloudflare credential. */
export class AuthError extends Schema.TaggedError<AuthError>()("AuthError", {
  message: Schema.String,
  hint: Schema.String,
}) {}

/**
 * Cloudflare API returned an error envelope or non-2xx status.
 *
 * `hint` is optional so an embedder that supplies its own `CloudflareApi` (see
 * `docs/dev/embedding.md`) can attach the fix that applies to *its* transport; when it is absent
 * the CLI falls back to the Cloudflare token hint.
 */
export class CloudflareApiError extends Schema.TaggedError<CloudflareApiError>()(
  "CloudflareApiError",
  {
    status: Schema.Number,
    code: Schema.optional(Schema.Number),
    message: Schema.String,
    endpoint: Schema.String,
    hint: Schema.optional(Schema.String),
  },
) {
  get isAuthError(): boolean {
    return this.status === 401 || this.status === 403 || this.code === 10000 || this.code === 9109
  }
}

export const CLOUDFLARE_TOKEN_FIX =
  "the token cannot access this endpoint; set CLOUDFLARE_API_TOKEN to an API token with the needed scope (Workers Observability: Read for logs/errors)"

/** The one-line fix for an auth failure; an embedder's own hint wins when it supplied one. */
export const authFixHint = (error: CloudflareApiError): string => error.hint ?? CLOUDFLARE_TOKEN_FIX

/** Worker name did not resolve to exactly one script. */
export class WorkerNotFound extends Schema.TaggedError<WorkerNotFound>()("WorkerNotFound", {
  name: Schema.String,
  candidates: Schema.Array(Schema.String),
}) {}

/** Observability (Workers Logs) is not enabled for the worker. */
export class ObservabilityDisabled extends Schema.TaggedError<ObservabilityDisabled>()(
  "ObservabilityDisabled",
  { worker: Schema.String },
) {}

/** A --since/--until value was neither a duration (15m, 2h, 1d, 30s) nor an ISO timestamp. */
export class InvalidDuration extends Schema.TaggedError<InvalidDuration>()("InvalidDuration", {
  input: Schema.String,
  message: Schema.String,
}) {}

/** No sourcemap could be found for the deployed version or locally. */
export class SourceUnresolved extends Schema.TaggedError<SourceUnresolved>()("SourceUnresolved", {
  worker: Schema.String,
  reason: Schema.String,
}) {}

/** The live tail could not be created or lost its connection for good. */
export class TailError extends Schema.TaggedError<TailError>()("TailError", {
  worker: Schema.String,
  message: Schema.String,
  attempts: Schema.optional(Schema.Number),
}) {}

/** Could not write the bundle directory. */
export class BundleWriteError extends Schema.TaggedError<BundleWriteError>()("BundleWriteError", {
  path: Schema.String,
  message: Schema.String,
}) {}

export type KvwnError =
  | AuthError
  | CloudflareApiError
  | WorkerNotFound
  | ObservabilityDisabled
  | SourceUnresolved
  | BundleWriteError
  | InvalidDuration
  | TailError

/** Exit code mapping shared by the CLI. */
export const exitCodeFor = (error: unknown): number => {
  if (typeof error === "object" && error !== null && "_tag" in error) {
    switch ((error as { _tag: string })._tag) {
      case "AuthError":
        return 2
      case "CloudflareApiError":
        return (error as CloudflareApiError).isAuthError ? 2 : 3
      case "TailError":
        return 3
      case "StationError": {
        // Not signed in is an auth problem; "no such issue" is the caller's; the rest is the
        // station's or the network's.
        const station = error as { isAuthError?: boolean; status?: number }
        if (station.isAuthError) return 2
        const status = station.status ?? 0
        return status >= 400 && status < 500 ? 1 : 3
      }
      case "WorkerNotFound":
      case "ObservabilityDisabled":
      case "SourceUnresolved":
      case "BundleWriteError":
      case "InvalidDuration":
        return 1
    }
  }
  return 1
}
