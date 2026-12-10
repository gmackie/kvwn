/**
 * Which project an ingest request is for, and which DSN key it presents.
 *
 * SDKs post to `/api/<project>/envelope/` and send the DSN's public key as a `sentry_key` query
 * parameter (JavaScript), in an `X-Sentry-Auth` header (most others), or, when the app tunnels
 * through its own server, as a `dsn` field in the envelope header.
 */

export interface IngestTarget {
  readonly projectId: number
  readonly endpoint: "envelope" | "store"
}

export interface IngestAuth {
  readonly publicKey: string
  /** The SDK's name and version, e.g. `sentry.javascript.react-native/8.28.1`. */
  readonly client?: string | undefined
}

export interface ParsedDsn {
  readonly publicKey: string
  readonly host: string
  readonly projectId: number
}

const TARGET = /^\/api\/(\d{1,15})\/(envelope|store)\/?$/
const KEY = /^[A-Za-z0-9]{8,64}$/

/** The project and endpoint for a request path, or undefined when the path is not an ingest path. */
export function ingestTarget(pathname: string): IngestTarget | undefined {
  const match = TARGET.exec(pathname)
  if (!match) return undefined
  return { projectId: Number(match[1]), endpoint: match[2] as "envelope" | "store" }
}

/** `Sentry sentry_key=abc, sentry_version=7, sentry_client=x/1` as a map of its fields. */
export function parseAuthHeader(value: string): Readonly<Record<string, string>> {
  const fields: Record<string, string> = {}
  for (const part of value.replace(/^\s*Sentry\s+/i, "").split(",")) {
    const eq = part.indexOf("=")
    if (eq < 0) continue
    const name = part.slice(0, eq).trim()
    if (name) fields[name] = part.slice(eq + 1).trim()
  }
  return fields
}

/** A DSN's parts. Project ids are numeric: the SDKs reject a DSN whose project id is not. */
export function parseDsn(dsn: string): ParsedDsn | undefined {
  let url: URL
  try {
    url = new URL(dsn)
  } catch {
    return undefined
  }
  const projectId = /\/(\d{1,15})\/?$/.exec(url.pathname)?.[1]
  if (!projectId || !KEY.test(url.username)) return undefined
  return { publicKey: url.username, host: url.host, projectId: Number(projectId) }
}

export interface AuthInput {
  readonly url: URL
  /** Read a request header; case-insensitive, as `Headers.get` is. */
  readonly header: (name: string) => string | null
  readonly envelopeHeader?: Readonly<Record<string, unknown>> | undefined
}

/**
 * The key a request presents, or undefined when it presents none that is well formed. Whether the
 * key belongs to the project is for the caller to check.
 */
export function resolveAuth(input: AuthInput): IngestAuth | undefined {
  const headerValue = input.header("x-sentry-auth") ?? ""
  const authorization = input.header("authorization") ?? ""
  const fields = parseAuthHeader(
    headerValue || (/^\s*Sentry\s/i.test(authorization) ? authorization : ""),
  )

  let publicKey = fields.sentry_key ?? input.url.searchParams.get("sentry_key") ?? ""
  const client = fields.sentry_client ?? input.url.searchParams.get("sentry_client") ?? undefined
  if (!publicKey && typeof input.envelopeHeader?.dsn === "string") {
    publicKey = parseDsn(input.envelopeHeader.dsn)?.publicKey ?? ""
  }
  if (!KEY.test(publicKey)) return undefined
  return { publicKey, client: client ? client.slice(0, 120) : undefined }
}
