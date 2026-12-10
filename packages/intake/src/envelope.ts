/**
 * Sentry's envelope wire format, as the SDKs serialise it.
 *
 * An envelope is lines of bytes: one JSON header, then for each item a JSON item header followed
 * by its payload. A payload either runs to the next newline, or, when the item header carries a
 * `length`, is exactly that many bytes (which is how binary attachments travel). Verified against
 * `serializeEnvelope` in @sentry/core 11.14.0 and the envelopes recorded in `test/fixtures`.
 */

export type EnvelopeFailure =
  | "empty"
  | "bad_header"
  | "bad_item_header"
  | "truncated"
  | "too_many_items"
  | "bad_payload"

export class EnvelopeError extends Error {
  readonly reason: EnvelopeFailure
  constructor(reason: EnvelopeFailure, message: string) {
    super(message)
    this.name = "EnvelopeError"
    this.reason = reason
  }
}

export interface EnvelopeItem {
  readonly type: string
  readonly header: Readonly<Record<string, unknown>>
  readonly payload: Uint8Array
}

export interface Envelope {
  readonly header: Readonly<Record<string, unknown>>
  readonly items: ReadonlyArray<EnvelopeItem>
}

/** Items one envelope may carry. SDKs send one to a handful; this only stops abuse. */
export const DEFAULT_MAX_ITEMS = 100

const NEWLINE = 10
const decoder = new TextDecoder()

export const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v)

function jsonObject(
  bytes: Uint8Array,
  reason: EnvelopeFailure,
  what: string,
): Record<string, unknown> {
  let value: unknown
  try {
    value = JSON.parse(decoder.decode(bytes))
  } catch {
    throw new EnvelopeError(reason, `${what} is not JSON`)
  }
  if (!isRecord(value)) throw new EnvelopeError(reason, `${what} is not a JSON object`)
  return value
}

/** Spaces, tabs and carriage returns only: a blank line between items, or a trailing newline. */
function isBlank(bytes: Uint8Array, start: number, end: number): boolean {
  for (let i = start; i < end; i++) {
    const b = bytes[i]
    if (b !== 13 && b !== 32 && b !== 9) return false
  }
  return true
}

/**
 * Split an envelope into its header and items. Payloads are views into `bytes`, not copies.
 * Throws `EnvelopeError`; it never throws anything else for malformed input.
 */
export function parseEnvelope(
  bytes: Uint8Array,
  options: { readonly maxItems?: number } = {},
): Envelope {
  const maxItems = options.maxItems ?? DEFAULT_MAX_ITEMS
  if (bytes.every((b) => b === NEWLINE || b === 13 || b === 32 || b === 9)) {
    throw new EnvelopeError("empty", "the body is empty")
  }

  let pos = 0
  const lineEnd = (): number => {
    const i = bytes.indexOf(NEWLINE, pos)
    return i < 0 ? bytes.length : i
  }

  let end = lineEnd()
  const header = jsonObject(bytes.subarray(pos, end), "bad_header", "the envelope header")
  pos = end + 1

  const items: EnvelopeItem[] = []
  while (pos < bytes.length) {
    end = lineEnd()
    if (isBlank(bytes, pos, end)) {
      pos = end + 1
      continue
    }
    const itemHeader = jsonObject(bytes.subarray(pos, end), "bad_item_header", "an item header")
    pos = end + 1
    const type = itemHeader.type
    if (typeof type !== "string" || type === "") {
      throw new EnvelopeError("bad_item_header", "an item header has no type")
    }
    if (items.length >= maxItems) {
      throw new EnvelopeError("too_many_items", `more than ${maxItems} items in one envelope`)
    }

    let payload: Uint8Array
    const length = itemHeader.length
    if (typeof length === "number" && Number.isInteger(length) && length >= 0) {
      if (pos + length > bytes.length) {
        throw new EnvelopeError(
          "truncated",
          `a ${type} item declares ${length} bytes but the body ends first`,
        )
      }
      payload = bytes.subarray(pos, pos + length)
      pos += length
      if (pos < bytes.length) {
        if (bytes[pos] !== NEWLINE) {
          throw new EnvelopeError("truncated", `a ${type} item is longer than its declared length`)
        }
        pos += 1
      }
    } else {
      end = lineEnd()
      payload = bytes.subarray(pos, end)
      pos = end + 1
    }
    items.push({ type, header: itemHeader, payload })
  }
  return { header, items }
}

/** An item's payload as JSON. Throws `EnvelopeError("bad_payload")` when it is not. */
export function itemJson(item: EnvelopeItem): unknown {
  try {
    return JSON.parse(decoder.decode(item.payload))
  } catch {
    throw new EnvelopeError("bad_payload", `the ${item.type} item's payload is not JSON`)
  }
}

/**
 * The rate-limit category an item type is counted under. SDKs match the categories in
 * `X-Sentry-Rate-Limits` against these, so the names must be theirs. The table mirrors
 * `DATA_CATEGORY_OVERRIDES` in @sentry/core 11.14.0.
 */
const CATEGORY_OVERRIDES: Readonly<Record<string, string>> = {
  sessions: "session",
  event: "error",
  client_report: "internal",
  user_report: "default",
  profile_chunk: "profile",
  replay_event: "replay",
  replay_recording: "replay",
  check_in: "monitor",
  raw_security: "security",
  log: "log_item",
  metric: "trace_metric",
}

export const dataCategory = (itemType: string): string => CATEGORY_OVERRIDES[itemType] ?? itemType
