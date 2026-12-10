/**
 * Keeping a stored event small.
 *
 * An event has to fit in one queue message after compression, and nobody reads the 400th
 * breadcrumb. Trimming happens after scrubbing and before the event is queued. It returns a copy.
 */

import { isRecord } from "./envelope.ts"
import { MAX_FRAMES } from "./event.ts"

export interface TrimLimits {
  readonly maxBreadcrumbs: number
  readonly maxString: number
  readonly maxFrames: number
  readonly maxDebugImages: number
  /** Past this many bytes of JSON, whole optional sections are dropped, largest first. */
  readonly maxBytes: number
}

export const DEFAULT_TRIM_LIMITS: TrimLimits = {
  maxBreadcrumbs: 50,
  maxString: 8192,
  maxFrames: MAX_FRAMES,
  maxDebugImages: 250,
  maxBytes: 200_000,
}

export interface TrimResult {
  readonly event: Record<string, unknown>
  /** What was cut, for the event's own record: `["breadcrumbs", "extra"]`. */
  readonly trimmed: ReadonlyArray<string>
}

const encoder = new TextEncoder()
const sizeOf = (value: unknown): number => encoder.encode(JSON.stringify(value)).byteLength

function capStrings(value: unknown, max: number, depth: number): unknown {
  if (typeof value === "string") return value.length > max ? `${value.slice(0, max)}…` : value
  if (depth > 32) return null
  if (Array.isArray(value)) return value.map((item) => capStrings(item, max, depth + 1))
  if (!isRecord(value)) return value
  const out: Record<string, unknown> = {}
  for (const [key, child] of Object.entries(value)) out[key] = capStrings(child, max, depth + 1)
  return out
}

/** Keep the newest `max` frames. Sentry orders frames oldest first, so those are the last ones. */
function capFrames(container: unknown, max: number, trimmed: Set<string>): unknown {
  if (Array.isArray(container)) return container.map((item) => capFrames(item, max, trimmed))
  if (!isRecord(container)) return container
  if (Array.isArray(container.values)) {
    return {
      ...container,
      values: container.values.map((v: unknown) => capFrames(v, max, trimmed)),
    }
  }
  const stack = container.stacktrace
  if (isRecord(stack) && Array.isArray(stack.frames) && stack.frames.length > max) {
    trimmed.add("frames")
    return { ...container, stacktrace: { ...stack, frames: stack.frames.slice(-max) } }
  }
  return container
}

/** Sections dropped whole when an event is still too big, in this order. */
const DROP_ORDER = ["extra", "breadcrumbs", "modules", "contexts", "tags"] as const

export function trimEvent(
  event: Record<string, unknown>,
  limits: TrimLimits = DEFAULT_TRIM_LIMITS,
): TrimResult {
  const trimmed = new Set<string>()
  const out = capStrings(event, limits.maxString, 0) as Record<string, unknown>

  const crumbs = Array.isArray(out.breadcrumbs)
    ? out.breadcrumbs
    : isRecord(out.breadcrumbs) && Array.isArray(out.breadcrumbs.values)
      ? out.breadcrumbs.values
      : undefined
  if (crumbs) {
    if (crumbs.length > limits.maxBreadcrumbs) trimmed.add("breadcrumbs")
    out.breadcrumbs = crumbs.slice(-limits.maxBreadcrumbs)
  }

  for (const key of ["exception", "threads"] as const) {
    if (out[key] !== undefined) out[key] = capFrames(out[key], limits.maxFrames, trimmed)
  }
  if (isRecord(out.stacktrace)) {
    out.stacktrace = (
      capFrames({ stacktrace: out.stacktrace }, limits.maxFrames, trimmed) as {
        stacktrace: unknown
      }
    ).stacktrace
  }

  const debugMeta = out.debug_meta
  if (
    isRecord(debugMeta) &&
    Array.isArray(debugMeta.images) &&
    debugMeta.images.length > limits.maxDebugImages
  ) {
    trimmed.add("debug_meta")
    out.debug_meta = { ...debugMeta, images: debugMeta.images.slice(0, limits.maxDebugImages) }
  }

  for (const key of DROP_ORDER) {
    if (sizeOf(out) <= limits.maxBytes) break
    if (out[key] === undefined) continue
    delete out[key]
    trimmed.add(key)
  }
  return { event: out, trimmed: [...trimmed] }
}
