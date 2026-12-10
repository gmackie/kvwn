/**
 * The shared, source-agnostic record for one worker invocation. Produced by the observability
 * query API (historical) and by live tail (trace-v1), consumed by the CLI, bundles, and the web UI.
 */

export type Outcome = "ok" | "exception" | "exceededCpu" | "exceededMemory" | "canceled" | "unknown"

export type TriggerType =
  | "fetch"
  | "scheduled"
  | "queue"
  | "alarm"
  | "email"
  | "rpc"
  | "tail"
  | "unknown"

export interface Trigger {
  readonly type: TriggerType
  readonly method?: string | undefined
  readonly url?: string | undefined
  readonly path?: string | undefined
  readonly cron?: string | undefined
  readonly queue?: string | undefined
  readonly rpcMethod?: string | undefined
}

export interface LogLine {
  readonly level: string
  /** ISO-8601 */
  readonly timestamp: string
  readonly message: ReadonlyArray<unknown>
}

export interface StackFrame {
  /** The original stack line, trimmed. */
  readonly raw: string
  readonly file?: string | undefined
  readonly line?: number | undefined
  readonly column?: number | undefined
  readonly fn?: string | undefined
  /** True once a sourcemap has mapped this frame back to original source. */
  readonly resolved: boolean
}

export interface ExceptionInfo {
  readonly name: string
  readonly message: string
  readonly stack?: string | undefined
  readonly frames: ReadonlyArray<StackFrame>
}

export interface Invocation {
  readonly requestId: string
  /** ISO-8601 */
  readonly timestamp: string
  readonly worker: string
  readonly versionId?: string | undefined
  readonly trigger: Trigger
  readonly outcome: Outcome
  readonly status?: number | undefined
  readonly colo?: string | undefined
  readonly durationMs?: number | undefined
  readonly cpuTimeMs?: number | undefined
  readonly wallTimeMs?: number | undefined
  readonly logs: ReadonlyArray<LogLine>
  readonly exceptions: ReadonlyArray<ExceptionInfo>
  readonly source: "observability" | "tail"
}

const OUTCOMES: ReadonlySet<string> = new Set([
  "ok",
  "exception",
  "exceededCpu",
  "exceededMemory",
  "canceled",
  "unknown",
])

export const normalizeOutcome = (raw: unknown): Outcome =>
  typeof raw === "string" && OUTCOMES.has(raw) ? (raw as Outcome) : "unknown"

const TRIGGERS: ReadonlySet<string> = new Set([
  "fetch",
  "scheduled",
  "queue",
  "alarm",
  "email",
  "rpc",
  "tail",
  "unknown",
])

export const normalizeTriggerType = (raw: unknown): TriggerType =>
  typeof raw === "string" && TRIGGERS.has(raw) ? (raw as TriggerType) : "unknown"

/** `"TypeError: x"` → `{ name: "TypeError", message: "x" }`; only the first line is considered. */
export const splitErrorString = (error: string): { name: string; message: string } => {
  const first = error.split("\n", 1)[0]?.trim() ?? ""
  const m = /^([A-Za-z_$][\w$]*(?:Error|Exception)?):\s*(.*)$/.exec(first)
  if (m?.[1]) return { name: m[1], message: m[2] ?? "" }
  return { name: "Error", message: first }
}

// `at fn (file:line:col)` and `at file:line:col`; `async ` prefix and `new ` are folded into fn.
const FRAME_WITH_FN = /^at\s+(?:async\s+)?(.+?)\s+\((.+?):(\d+):(\d+)\)$/
const FRAME_BARE = /^at\s+(?:async\s+)?(.+?):(\d+):(\d+)$/

/** Parse V8 / workerd stack text into frames. Frames start unresolved. */
export const parseStackFrames = (stack: string): ReadonlyArray<StackFrame> => {
  const frames: Array<StackFrame> = []
  for (const line of stack.split("\n")) {
    const raw = line.trim()
    if (!raw.startsWith("at ")) continue
    const withFn = FRAME_WITH_FN.exec(raw)
    if (withFn) {
      frames.push({
        raw,
        fn: withFn[1],
        file: withFn[2],
        line: Number(withFn[3]),
        column: Number(withFn[4]),
        resolved: false,
      })
      continue
    }
    const bare = FRAME_BARE.exec(raw)
    if (bare) {
      frames.push({
        raw,
        file: bare[1],
        line: Number(bare[2]),
        column: Number(bare[3]),
        resolved: false,
      })
      continue
    }
    frames.push({ raw, resolved: false })
  }
  return frames
}

/** Build an ExceptionInfo from an error string and optional stack text. */
export const exceptionFrom = (error: string, stack?: string): ExceptionInfo => {
  const { name, message } = splitErrorString(error)
  const stackText = stack ?? (error.includes("\n    at ") ? error : undefined)
  return { name, message, stack: stackText, frames: stackText ? parseStackFrames(stackText) : [] }
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v)
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined)

const pathOf = (url: string | undefined): string | undefined => {
  if (!url) return undefined
  try {
    return new URL(url).pathname
  } catch {
    return undefined
  }
}

/**
 * Interpret an `event` union keyed by trigger (identical in observability `$workers.event` and
 * trace-v1 `event`) into a Trigger. `eventType` is the observability hint, if any.
 */
export const triggerFromEvent = (eventType: unknown, event: unknown): Trigger => {
  const e = isRecord(event) ? event : {}
  if (isRecord(e.request)) {
    const url = str(e.request.url)
    return {
      type: "fetch",
      method: str(e.request.method),
      url,
      path: str(e.request.path) ?? pathOf(url),
    }
  }
  if (typeof e.cron === "string") return { type: "scheduled", cron: e.cron }
  if (typeof e.queue === "string") return { type: "queue", queue: e.queue }
  if (typeof e.rpcMethod === "string") return { type: "rpc", rpcMethod: e.rpcMethod }
  if ("mailFrom" in e) return { type: "email" }
  if ("consumedEvents" in e) return { type: "tail" }
  if ("scheduledTime" in e) return { type: "alarm" }
  return { type: normalizeTriggerType(eventType) }
}
