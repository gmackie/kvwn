/**
 * Removing private data from an event before anything is queued or stored.
 *
 * This is the second line of defence behind each app's own scrubbing. It works on the event as
 * the SDK sent it and returns a copy; the input is not changed. Three kinds of rule apply:
 *
 *  1. Whole fields that are never kept: IP addresses, cookies, request bodies, the request
 *     environment, local variables in stack frames, and everything about the user except an id.
 *  2. Values whose key looks secret (`password`, `apiKey`, `session_id`): replaced whatever
 *     they hold.
 *  3. Values that look secret wherever they appear in free text: IP addresses, email addresses,
 *     bearer tokens, JSON Web Tokens, well-known API key formats and card numbers.
 *
 * Stack frames are code, not user data, so rule 3 leaves their file and function names alone:
 * `node_modules/@scope/pkg@1.2.3/x.js` would otherwise read as an email address.
 */

import { isRecord } from "./envelope.ts"
import { fnv1aHex } from "./hash.ts"

export const FILTERED = "[Filtered]"

export interface ScrubOptions {
  /** User fields to keep besides `id`. Empty by default. */
  readonly keepUserFields?: ReadonlyArray<string>
}

export interface ScrubResult {
  readonly event: Record<string, unknown>
  /** How many values were removed or replaced. */
  readonly removed: number
}

const SECRET_WORDS: ReadonlySet<string> = new Set([
  "password",
  "passwd",
  "pwd",
  "passphrase",
  "secret",
  "secrets",
  "token",
  "tokens",
  "apikey",
  "auth",
  "authorization",
  "authentication",
  "credential",
  "credentials",
  "session",
  "sessionid",
  "sid",
  "cookie",
  "cookies",
  "card",
  "cardnumber",
  "cvv",
  "cvc",
  "ssn",
  "signature",
  "bearer",
  "otp",
  "pin",
])
const SECRET_PAIRS: ReadonlySet<string> = new Set([
  "api key",
  "private key",
  "secret key",
  "access key",
  "client secret",
])

/** `apiKey`, `api_key`, `API-KEY` and `X-Api-Key` all split into the same lower-case words. */
function words(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w !== "")
}

/** Whether a key names something secret. Whole words only, so `author` and `discard` do not match. */
export function isSecretKey(key: string): boolean {
  const parts = words(key)
  for (let i = 0; i < parts.length; i++) {
    const word = parts[i]!
    if (SECRET_WORDS.has(word)) return true
    const next = parts[i + 1]
    if (next !== undefined && SECRET_PAIRS.has(`${word} ${next}`)) return true
  }
  return false
}

const IP_HEADERS: ReadonlySet<string> = new Set([
  "x-forwarded-for",
  "x-real-ip",
  "x-client-ip",
  "cf-connecting-ip",
  "cf-connecting-ipv6",
  "cf-pseudo-ipv4",
  "true-client-ip",
  "fastly-client-ip",
  "forwarded",
  "x-cluster-client-ip",
  "remote-addr",
])

/** Keys whose values are versions or build ids: dotted numbers there are not IP addresses. */
const VERSION_KEYS: ReadonlySet<string> = new Set([
  "release",
  "dist",
  "version",
  "build",
  "app_version",
  "app_build",
  "kernel_version",
  "raw_description",
  "sdk",
  "modules",
  "debug_meta",
  "packages",
])

const IPV4 = /(?<![\d.])(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)(?![\d.])/g
const IPV6_CANDIDATE = /(?<![\w:.])[0-9a-f:]{2,39}(?:%[\w]+)?(?![\w:])/gi
const EMAIL = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi
const JWT = /\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{4,}/g
const AUTH_SCHEME = /\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{8,}/gi
const KNOWN_KEYS =
  /\b(?:(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{8,}|gh[pousr]_[A-Za-z0-9]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})\b/g
const SECRET_PAIR =
  /\b(pass(?:word|wd)?|pwd|secret|token|api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|auth|session(?:[_-]?id)?|sid|signature|sig|code|key)=([^&\s"'<>]+)/gi
const CARD =
  /(?<![\d-])(?:\d{15,16}|\d{4}[ -]\d{4}[ -]\d{4}[ -]\d{4}|\d{4}[ -]\d{6}[ -]\d{5})(?![\d-])/g

function luhn(digits: string): boolean {
  let sum = 0
  let double = false
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48
    if (double) {
      d *= 2
      if (d > 9) d -= 9
    }
    sum += d
    double = !double
  }
  return sum % 10 === 0
}

function isIpv6(candidate: string): boolean {
  const address = candidate.split("%")[0]!
  if ((address.match(/:/g) ?? []).length < 2) return false
  try {
    return new URL(`http://[${address}]/`).hostname !== ""
  } catch {
    return false
  }
}

/** Query-string values replaced, names kept: `?session=abc&plan=pro` → `?session=[Filtered]&plan=[Filtered]`. */
export function scrubQuery(query: string): string {
  const lead = query.startsWith("?") ? "?" : ""
  return (
    lead +
    query
      .slice(lead.length)
      .split("&")
      .map((pair) => {
        const eq = pair.indexOf("=")
        return eq < 0 || eq === pair.length - 1 ? pair : `${pair.slice(0, eq)}=${FILTERED}`
      })
      .join("&")
  )
}

/** A URL with its query values and any `user:pass@` removed. Text that is not a URL is returned as it was. */
export function scrubUrl(url: string): string {
  const hash = url.indexOf("#")
  const beforeHash = hash < 0 ? url : url.slice(0, hash)
  const q = beforeHash.indexOf("?")
  const base = (q < 0 ? beforeHash : beforeHash.slice(0, q)).replace(
    /^([a-z][a-z0-9+.-]*:\/\/)[^/@\s]+@/i,
    "$1",
  )
  return q < 0 ? base : `${base}${scrubQuery(beforeHash.slice(q))}`
}

interface Counter {
  removed: number
}

/** Rule 3: values that look secret, wherever they are in a piece of free text. */
export function scrubText(text: string, counter: Counter = { removed: 0 }, ips = true): string {
  if (text.length < 6) return text
  const count = (replacement: string) => () => {
    counter.removed++
    return replacement
  }
  let out = text
    .replace(JWT, count("[jwt]"))
    .replace(AUTH_SCHEME, (_m, scheme: string) => {
      counter.removed++
      return `${scheme} ${FILTERED}`
    })
    .replace(KNOWN_KEYS, count(FILTERED))
    .replace(SECRET_PAIR, (_m, name: string) => {
      counter.removed++
      return `${name}=${FILTERED}`
    })
    .replace(EMAIL, count("[email]"))
    .replace(CARD, (m) => {
      if (!luhn(m.replace(/[ -]/g, ""))) return m
      counter.removed++
      return "[card]"
    })
  if (ips) {
    out = out.replace(IPV4, count("[ip]")).replace(IPV6_CANDIDATE, (m) => {
      if (!isIpv6(m)) return m
      counter.removed++
      return "[ip]"
    })
  }
  return out
}

const MAX_DEPTH = 24

/**
 * Rules 2 and 3 over any JSON value. `ips` is off inside version-like fields. `keys` is off
 * where the keys are names the SDK chose, not the app: a dependency called `cookie` in the
 * module list is not a cookie.
 */
function scrubValue(
  value: unknown,
  counter: Counter,
  ips: boolean,
  depth: number,
  keys = true,
): unknown {
  if (typeof value === "string") return scrubText(value, counter, ips)
  if (depth > MAX_DEPTH) return "[Truncated]"
  if (Array.isArray(value)) {
    // [name, value] pairs, the way some SDKs send headers and tags.
    if (
      keys &&
      value.length === 2 &&
      typeof value[0] === "string" &&
      typeof value[1] === "string" &&
      isSecretKey(value[0])
    ) {
      counter.removed++
      return [value[0], FILTERED]
    }
    return value.map((item) => scrubValue(item, counter, ips, depth + 1, keys))
  }
  if (!isRecord(value)) return value
  const out: Record<string, unknown> = {}
  for (const [key, child] of Object.entries(value)) {
    if (keys && child !== null && child !== undefined && child !== "" && isSecretKey(key)) {
      counter.removed++
      out[key] = FILTERED
      continue
    }
    out[key] = scrubValue(child, counter, ips && !VERSION_KEYS.has(key), depth + 1, keys)
  }
  return out
}

/** Stack frames: drop local variables, keep everything else exactly as sent. */
function scrubFrames(stacktrace: unknown, counter: Counter): unknown {
  if (!isRecord(stacktrace) || !Array.isArray(stacktrace.frames)) return stacktrace
  return {
    ...stacktrace,
    frames: stacktrace.frames.map((frame: unknown) => {
      if (!isRecord(frame) || !("vars" in frame)) return frame
      const { vars: _vars, ...rest } = frame
      counter.removed++
      return rest
    }),
  }
}

function scrubHeaders(headers: unknown, counter: Counter): unknown {
  const keep = (name: string): boolean => {
    const lower = name.toLowerCase()
    if (IP_HEADERS.has(lower) || isSecretKey(name)) {
      counter.removed++
      return false
    }
    return true
  }
  if (Array.isArray(headers)) {
    return headers
      .filter((pair) => !(Array.isArray(pair) && typeof pair[0] === "string" && !keep(pair[0])))
      .map((pair) => scrubValue(pair, counter, true, 0))
  }
  if (!isRecord(headers)) return headers
  const out: Record<string, unknown> = {}
  for (const [name, value] of Object.entries(headers)) {
    if (!keep(name)) continue
    out[name] =
      name.toLowerCase() === "referer" && typeof value === "string"
        ? scrubUrl(value)
        : scrubValue(value, counter, true, 0)
  }
  return out
}

function scrubRequest(request: unknown, counter: Counter): unknown {
  if (!isRecord(request)) return request
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(request)) {
    if (key === "cookies" || key === "data" || key === "env") {
      if (value !== undefined && value !== null) counter.removed++
      continue
    }
    if (key === "headers") out[key] = scrubHeaders(value, counter)
    else if (key === "url" && typeof value === "string") out[key] = scrubUrl(value)
    else if (key === "query_string") {
      if (typeof value === "string") out[key] = scrubQuery(value)
      else if (Array.isArray(value)) {
        out[key] = value.map((pair: unknown) =>
          Array.isArray(pair) && pair.length === 2 ? [pair[0], FILTERED] : pair,
        )
      } else if (isRecord(value)) {
        out[key] = Object.fromEntries(Object.keys(value).map((k) => [k, FILTERED]))
      }
    } else out[key] = scrubValue(value, counter, true, 0)
  }
  return out
}

function scrubUser(user: unknown, keep: ReadonlyArray<string>, counter: Counter): unknown {
  if (!isRecord(user)) return undefined
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(user)) {
    if (value === undefined || value === null) continue
    if (key === "id") {
      if (typeof value !== "string" && typeof value !== "number") {
        counter.removed++
        continue
      }
      const id = String(value)
      // An id that is really an email address or an IP is kept only as a stable label.
      const looksPrivate = scrubText(id) !== id
      if (looksPrivate) counter.removed++
      out.id = looksPrivate ? `anon-${fnv1aHex(id)}` : id.slice(0, 128)
    } else if (keep.includes(key) && key !== "ip_address") {
      out[key] = scrubValue(value, counter, true, 0)
    } else counter.removed++
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function scrubBreadcrumb(crumb: unknown, counter: Counter): unknown {
  if (!isRecord(crumb)) return crumb
  const out = scrubValue(crumb, counter, true, 0) as Record<string, unknown>
  if (isRecord(out.data)) {
    const data = { ...out.data }
    for (const key of ["url", "to", "from"]) {
      const value = data[key]
      if (typeof value === "string") data[key] = scrubUrl(value)
    }
    out.data = data
  }
  return out
}

/** Stack traces live in `exception.values[]`, `threads.values[]` and a top-level `stacktrace`. */
function scrubStacks(container: unknown, counter: Counter): unknown {
  if (Array.isArray(container)) return container.map((item) => scrubStacks(item, counter))
  if (!isRecord(container)) return container
  const values = Array.isArray(container.values) ? container.values : undefined
  if (values) {
    return { ...container, values: values.map((item: unknown) => scrubStacks(item, counter)) }
  }
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(container)) {
    if (key === "stacktrace" || key === "raw_stacktrace") out[key] = scrubFrames(value, counter)
    else out[key] = scrubValue(value, counter, true, 0)
  }
  return out
}

/**
 * A copy of `event` with private data removed. `event` is a Sentry event payload: the JSON of an
 * `event` envelope item or of a legacy `/store/` body.
 */
export function scrubEvent(
  event: Record<string, unknown>,
  options: ScrubOptions = {},
): ScrubResult {
  const counter: Counter = { removed: 0 }
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(event)) {
    switch (key) {
      case "user": {
        const user = scrubUser(value, options.keepUserFields ?? [], counter)
        if (user !== undefined) out.user = user
        break
      }
      case "request":
        out.request = scrubRequest(value, counter)
        break
      case "exception":
      case "threads":
        out[key] = scrubStacks(value, counter)
        break
      case "stacktrace":
        out.stacktrace = scrubFrames(value, counter)
        break
      case "breadcrumbs": {
        const list = Array.isArray(value) ? value : isRecord(value) ? value.values : undefined
        out.breadcrumbs = Array.isArray(list)
          ? list.map((crumb: unknown) => scrubBreadcrumb(crumb, counter))
          : []
        break
      }
      case "contexts": {
        const contexts = scrubValue(value, counter, true, 0)
        if (!isRecord(contexts)) {
          out.contexts = contexts
          break
        }
        const next: Record<string, unknown> = { ...contexts }
        if ("geo" in next) {
          delete next.geo
          counter.removed++
        }
        if (isRecord(next.device) && "name" in next.device) {
          // A device name is usually its owner's name: "Pat's iPhone".
          const { name: _name, ...device } = next.device
          next.device = device
          counter.removed++
        }
        out.contexts = next
        break
      }
      case "sdk":
      case "modules":
      case "debug_meta":
      case "release":
      case "dist":
        out[key] = scrubValue(value, counter, false, 0, false)
        break
      default:
        out[key] = scrubValue(value, counter, !VERSION_KEYS.has(key), 0)
    }
  }
  return { event: out, removed: counter.removed }
}
