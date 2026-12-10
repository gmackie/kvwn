/**
 * Grouping: which issue an event belongs to.
 *
 * An event's fingerprint is a hash of its exception type, its message with the variable parts
 * taken out (numbers, ids, URLs, emails, quoted values), and the top three frames of the app's
 * own code. Frames are keyed on file and function, not line and column, and content hashes are
 * dropped from bundle names, so a rebuild does not split an issue. An app can override this with
 * Sentry's `fingerprint`, where `{{ default }}` stands for the hash kvwn would have used.
 *
 * `normalizeMessage` and `stableFile` are adapted from Dataflare (MIT); see
 * THIRD_PARTY_NOTICES.md in this package.
 */

import type { Frame, IntakeEvent } from "./event.ts"
import { sha256Hex } from "./hash.ts"

/** The message with its variable parts replaced, so "id 123 not found" and "id 456 not found" match. */
export function normalizeMessage(message: string): string {
  return (
    message
      .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, "<email>")
      .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s'"`)]+/gi, "<url>")
      .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<uuid>")
      // Added here: Dataflare's next rule misses addresses with no decimal digit, like 0xdeadbeef.
      .replace(/\b0x[0-9a-f]+\b/gi, "<hex>")
      .replace(/\b(?:0x)?[0-9a-f]*\d[0-9a-f]*\b/gi, (m) =>
        m.length >= 8 || /^0x/i.test(m) ? "<hex>" : m,
      )
      .replace(/\d+(\.\d+)?/g, "<n>")
      .replace(/(["'`])(?:(?!\1).){1,200}\1/g, "<str>")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 500)
  )
}

/** A bundle's file without its content hash: "/assets/index-BxT8QXh2.js" → "/assets/index.js". */
export function stableFile(file: string): string {
  let path = file.split(/[?#]/)[0]!
  try {
    path = new URL(path).pathname
  } catch {
    // a path already
  }
  return path
    .replace(/[-.~][A-Za-z0-9_]{8,}(?=\.(?:m?js|cjs|jsx|ts|tsx)$)/, "")
    .replace(/[-.][0-9a-f]{6,}(?=\.)/g, "")
}

/** Minified function names ("a", "Xe") change with every build, so they are left out. */
const minified = (fn: string): boolean => fn.length <= 2 || /^[a-zA-Z_$][\w$]?$/.test(fn)

const basename = (path: string): string => path.split(/[\\/]/).pop() ?? path

/** What a frame contributes to the fingerprint. */
export function frameKey(frame: Frame): string {
  const fn = (frame.fn ?? "").replace(/^(async |new )/, "").replace(/^Object\./, "")
  const name = minified(fn) ? "" : fn
  if (frame.file !== undefined) return `${stableFile(frame.file)}|${name}`
  if (frame.module !== undefined) return `${frame.module}|${name}`
  // A native frame with no symbol: its offset inside the binary is stable for one build.
  if (frame.package !== undefined) {
    let offset = ""
    if (name === "" && frame.instructionAddr !== undefined && frame.imageAddr !== undefined) {
      try {
        offset = `+0x${(BigInt(frame.instructionAddr) - BigInt(frame.imageAddr)).toString(16)}`
      } catch {
        offset = ""
      }
    }
    return `${basename(frame.package)}${offset}|${name}`
  }
  return `|${name}`
}

/** How many of the app's own frames take part. More would split one bug across call paths. */
export const FINGERPRINT_FRAMES = 3

/** The parts hashed when the app set no fingerprint of its own. Exported so tests can show them. */
export function defaultFingerprintParts(event: IntakeEvent): string[] {
  const thrown = event.exceptions[0]
  if (!thrown) return ["message", normalizeMessage(event.message ?? event.title)]
  const own = thrown.frames.filter((f) => f.inApp)
  const top = (own.length > 0 ? own : thrown.frames).slice(0, FINGERPRINT_FRAMES).map(frameKey)
  return [thrown.type, normalizeMessage(thrown.value), ...top]
}

const DEFAULT_MARKER = /^\{\{\s*default\s*\}\}$/

export interface Fingerprint {
  /** Hex SHA-256. */
  readonly hash: string
  /** The issue id a new issue for this fingerprint gets: the hash's first 16 characters. */
  readonly issueId: string
  /** Whether the app's own `fingerprint` decided the grouping. */
  readonly custom: boolean
}

/** Issue ids come from the fingerprint, so two events processed at once agree on the id. */
export const issueIdFor = (hash: string): string => hash.slice(0, 16)

export async function fingerprintOf(event: IntakeEvent): Promise<Fingerprint> {
  const base = await sha256Hex(defaultFingerprintParts(event).join("\n"))
  const override = event.fingerprint
  if (!override || override.every((part) => DEFAULT_MARKER.test(part))) {
    return { hash: base, issueId: issueIdFor(base), custom: false }
  }
  const parts = override.map((part) => (DEFAULT_MARKER.test(part) ? base : part))
  const hash = await sha256Hex(`custom\n${parts.join("\n")}`)
  return { hash, issueId: issueIdFor(hash), custom: true }
}

const encoder = new TextEncoder()

/**
 * A cheap, synchronous stand-in for the fingerprint, for rate-limiting at the door before an
 * event is parsed properly: the same error from a device stuck in a loop gets the same key. It
 * is deliberately coarser than the real fingerprint (no stack), and is never stored.
 */
export function floodKey(event: IntakeEvent): string {
  const thrown = event.exceptions[0]
  const basis = thrown
    ? `${thrown.type}\n${normalizeMessage(thrown.value).slice(0, 120)}`
    : `message\n${normalizeMessage(event.message ?? event.title).slice(0, 120)}`
  let hash = 0x811c9dc5
  for (const byte of encoder.encode(basis)) {
    hash ^= byte
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, "0")
}
