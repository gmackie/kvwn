/**
 * Pure parsing of trace-v1 frames (what a Workers tail websocket sends) into the shared
 * `Invocation` record. Never throws: anything unrecognised yields `undefined`.
 */

import {
  type ExceptionInfo,
  exceptionFrom,
  type Invocation,
  type LogLine,
  normalizeOutcome,
  triggerFromEvent,
} from "./invocation.ts"

/** A loosely-typed `TailEventMessage` as validated by `parseTraceMessage`. */
export interface TraceFrame {
  readonly outcome: string
  readonly scriptName?: string | undefined
  readonly scriptVersion?: { readonly id?: string | undefined } | undefined
  readonly entrypoint?: string | undefined
  /** epoch ms */
  readonly eventTimestamp: number
  readonly event: unknown
  readonly logs: ReadonlyArray<Record<string, unknown>>
  readonly exceptions: ReadonlyArray<Record<string, unknown>>
  readonly wallTime?: number | undefined
  readonly cpuTime?: number | undefined
  readonly truncated?: boolean | undefined
}

export type TraceInfoType = "overload" | "overload-stop"

export type TraceMessage =
  | { readonly _tag: "event"; readonly frame: TraceFrame }
  | { readonly _tag: "info"; readonly type: TraceInfoType; readonly message: string }

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v)
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined)
const num = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) ? v : undefined
const iso = (ms: number) => new Date(ms).toISOString()

const recordArray = (v: unknown): ReadonlyArray<Record<string, unknown>> | undefined => {
  if (v === undefined || v === null) return []
  if (!Array.isArray(v)) return undefined
  return v.filter(isRecord)
}

/** Parse raw JSON text or an already-parsed value into a classified trace message. */
export const parseTraceMessage = (input: unknown): TraceMessage | undefined => {
  let value = input
  if (typeof value === "string") {
    try {
      value = JSON.parse(value)
    } catch {
      return undefined
    }
  }
  if (!isRecord(value)) return undefined
  const infoType = value.type
  if (infoType === "overload" || infoType === "overload-stop") {
    return { _tag: "info", type: infoType, message: str(value.message) ?? infoType }
  }
  const outcome = str(value.outcome)
  if (outcome === undefined) return undefined
  const logs = recordArray(value.logs)
  const exceptions = recordArray(value.exceptions)
  if (logs === undefined || exceptions === undefined) return undefined
  const version = isRecord(value.scriptVersion) ? { id: str(value.scriptVersion.id) } : undefined
  return {
    _tag: "event",
    frame: {
      outcome,
      scriptName: str(value.scriptName),
      scriptVersion: version,
      entrypoint: str(value.entrypoint),
      eventTimestamp: num(value.eventTimestamp) ?? Date.now(),
      event: value.event,
      logs,
      exceptions,
      wallTime: num(value.wallTime),
      cpuTime: num(value.cpuTime),
      truncated: typeof value.truncated === "boolean" ? value.truncated : undefined,
    },
  }
}

const headerValue = (event: unknown, name: string): string | undefined => {
  if (!isRecord(event) || !isRecord(event.request) || !isRecord(event.request.headers)) {
    return undefined
  }
  const headers = event.request.headers
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === name && typeof v === "string" && v.length > 0) return v
  }
  return undefined
}

const coloOf = (event: unknown): string | undefined =>
  isRecord(event) && isRecord(event.request) && isRecord(event.request.cf)
    ? str(event.request.cf.colo)
    : undefined

const statusOf = (event: unknown): number | undefined =>
  isRecord(event) && isRecord(event.response) ? num(event.response.status) : undefined

/** FNV-1a over a string, as 8 hex chars. Stable and dependency-free. */
const fnv1a = (s: string): string => {
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h.toString(16).padStart(8, "0")
}

/**
 * Trace frames carry no request id. Use the `cf-ray` request header when present, otherwise a
 * stable synthetic id derived from the frame's timestamp and content.
 */
const requestIdOf = (frame: TraceFrame): string => {
  const ray = headerValue(frame.event, "cf-ray")
  if (ray) return ray
  let body = ""
  try {
    body = JSON.stringify([frame.event, frame.logs, frame.exceptions, frame.outcome])
  } catch {
    body = String(frame.eventTimestamp)
  }
  return `tail-${frame.eventTimestamp.toString(36)}-${fnv1a(body)}`
}

const logLine = (raw: Record<string, unknown>, fallbackTs: number): LogLine => {
  const message = raw.message
  return {
    level: str(raw.level) ?? "log",
    timestamp: iso(num(raw.timestamp) ?? fallbackTs),
    message: Array.isArray(message) ? message : message === undefined ? [] : [message],
  }
}

const exceptionInfo = (raw: Record<string, unknown>): ExceptionInfo => {
  const name = str(raw.name) ?? "Error"
  const message = str(raw.message) ?? ""
  const ex = exceptionFrom(`${name}: ${message}`, str(raw.stack))
  return { ...ex, name }
}

/** Convert a validated frame into an Invocation (`source: "tail"`). */
export const invocationFromTraceFrame = (worker: string, frame: TraceFrame): Invocation => {
  const wall = frame.wallTime
  return {
    requestId: requestIdOf(frame),
    timestamp: iso(frame.eventTimestamp),
    worker: frame.scriptName ?? worker,
    versionId: frame.scriptVersion?.id,
    trigger: triggerFromEvent(undefined, frame.event),
    outcome: normalizeOutcome(frame.outcome),
    status: statusOf(frame.event),
    colo: coloOf(frame.event),
    durationMs: wall,
    cpuTimeMs: frame.cpuTime,
    wallTimeMs: wall,
    logs: frame.logs.map((l) => logLine(l, frame.eventTimestamp)),
    exceptions: frame.exceptions.map(exceptionInfo),
    source: "tail",
  }
}

/** JSON text or object → Invocation; `undefined` for info frames and malformed input. */
export const traceMessageToInvocation = (
  worker: string,
  message: unknown,
): Invocation | undefined => {
  const parsed = parseTraceMessage(message)
  if (parsed === undefined || parsed._tag !== "event") return undefined
  return invocationFromTraceFrame(worker, parsed.frame)
}
