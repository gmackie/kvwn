/**
 * A Sentry event reduced to what kvwn groups, counts and lists.
 *
 * The SDKs send far more than this (the full payload is kept, scrubbed, as the raw event). This
 * is the part every later step reads, in one shape whatever SDK sent it. Two orderings are
 * flipped on the way in, because Sentry sends both oldest-first: here `exceptions[0]` is the
 * error that was thrown (its causes follow), and `frames[0]` is where it was thrown.
 */

import { isRecord } from "./envelope.ts"

export type Level = "fatal" | "error" | "warning" | "info" | "debug"

export interface Frame {
  readonly fn?: string | undefined
  /** The file as the SDK reported it: a path, a URL, or `app:///index.android.bundle`. */
  readonly file?: string | undefined
  readonly module?: string | undefined
  readonly line?: number | undefined
  readonly column?: number | undefined
  /** Whether the frame is the app's own code, as opposed to a dependency or the runtime. */
  readonly inApp: boolean
  readonly contextLine?: string | undefined
  /** Native frames only: the binary image, and addresses as hex strings. */
  readonly package?: string | undefined
  readonly instructionAddr?: string | undefined
  readonly imageAddr?: string | undefined
}

export interface ExceptionValue {
  /**
   * The error's class name. Empty for a synthetic exception: `captureMessage` sends its text as
   * an exception with no type, only so that it can carry the stack of the place that called it.
   */
  readonly type: string
  readonly value: string
  readonly synthetic: boolean
  /** False when the error was never caught: a crash. Undefined when the SDK did not say. */
  readonly handled?: boolean | undefined
  readonly mechanism?: string | undefined
  readonly frames: ReadonlyArray<Frame>
}

/** A build artefact a stack refers to: a source map by debug id, or a native binary image. */
export interface DebugImage {
  readonly type: string
  readonly debugId: string
  readonly codeFile?: string | undefined
}

export interface IntakeEvent {
  /** 32 lower-case hex characters. */
  readonly eventId: string
  /** When it happened, in milliseconds since the epoch, clamped to a sane window. */
  readonly timestamp: number
  readonly level: Level
  readonly platform: string
  readonly release?: string | undefined
  readonly dist?: string | undefined
  readonly environment?: string | undefined
  readonly transaction?: string | undefined
  readonly message?: string | undefined
  readonly exceptions: ReadonlyArray<ExceptionValue>
  /** The app's own grouping override, if it set one. */
  readonly fingerprint?: ReadonlyArray<string> | undefined
  readonly tags: Readonly<Record<string, string>>
  readonly userId?: string | undefined
  readonly sdk?: { readonly name: string; readonly version: string } | undefined
  readonly os?: string | undefined
  readonly device?: string | undefined
  readonly runtime?: string | undefined
  readonly debugImages: ReadonlyArray<DebugImage>
  /** One line for lists: `TypeError: x is not a function`. */
  readonly title: string
  /** Where it happened, for lists: the top frame of the app's own code. */
  readonly culprit?: string | undefined
}

export class EventError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "EventError"
  }
}

export const MAX_FRAMES = 60
const MAX_EXCEPTIONS = 8
const MAX_TAGS = 60
const LEVELS: ReadonlySet<string> = new Set(["fatal", "error", "warning", "info", "debug"])
const DAY_MS = 86_400_000
/** Phones hold a crash until the next launch, sometimes for weeks. Older than this is a bad clock. */
const MAX_AGE_MS = 30 * DAY_MS
const MAX_FUTURE_MS = 60_000

function text(value: unknown, max: number): string | undefined {
  if (typeof value === "string") return value === "" ? undefined : value.slice(0, max)
  if (typeof value === "number" || typeof value === "boolean") return String(value)
  return undefined
}

function int(value: unknown): number | undefined {
  const n = typeof value === "string" ? Number(value) : value
  return typeof n === "number" && Number.isFinite(n) && n >= 0 ? Math.trunc(n) : undefined
}

function hexAddr(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return `0x${value.toString(16)}`
  return typeof value === "string" && /^(0x)?[0-9a-f]+$/i.test(value)
    ? value.toLowerCase()
    : undefined
}

const VENDOR =
  /(^|[\\/])(node_modules|vendor|bower_components|Pods|\.pnpm)[\\/]|^(node:|internal[\\/]|native$|\[native code\])|^(chrome|moz|safari(-web)?)-extension:/

/** Used only when the SDK did not say: dependencies and runtime internals are not the app's code. */
function guessInApp(file: string | undefined, module: string | undefined): boolean {
  if (file !== undefined) return !VENDOR.test(file) && !file.startsWith("<")
  return module !== undefined
}

function frameOf(raw: unknown): Frame | undefined {
  if (!isRecord(raw)) return undefined
  const fn = text(raw.function, 300)
  const file = text(raw.filename, 500) ?? text(raw.abs_path, 500)
  const module = text(raw.module, 300)
  const frame: Frame = {
    fn: fn === "?" || fn === "<anonymous>" ? undefined : fn,
    file,
    module,
    line: int(raw.lineno),
    column: int(raw.colno),
    inApp: typeof raw.in_app === "boolean" ? raw.in_app : guessInApp(file, module),
    contextLine: text(raw.context_line, 300),
    package: text(raw.package, 300),
    instructionAddr: hexAddr(raw.instruction_addr),
    imageAddr: hexAddr(raw.image_addr),
  }
  const empty =
    frame.fn === undefined &&
    frame.file === undefined &&
    frame.module === undefined &&
    frame.instructionAddr === undefined
  return empty ? undefined : frame
}

/** Frames with the place it was thrown first. Sentry sends them the other way round. */
function framesOf(stacktrace: unknown): Frame[] {
  if (!isRecord(stacktrace) || !Array.isArray(stacktrace.frames)) return []
  const out: Frame[] = []
  for (let i = stacktrace.frames.length - 1; i >= 0 && out.length < MAX_FRAMES; i--) {
    const frame = frameOf(stacktrace.frames[i])
    if (frame) out.push(frame)
  }
  return out
}

function listOf(container: unknown): ReadonlyArray<unknown> {
  if (Array.isArray(container)) return container
  return isRecord(container) && Array.isArray(container.values) ? container.values : []
}

function exceptionsOf(raw: Record<string, unknown>): ExceptionValue[] {
  const values = listOf(raw.exception)
  const out: ExceptionValue[] = []
  // Sentry orders a chain cause-first; the last one is the error that was thrown.
  for (let i = values.length - 1; i >= 0 && out.length < MAX_EXCEPTIONS; i--) {
    const value = values[i]
    if (!isRecord(value)) continue
    const mechanism = isRecord(value.mechanism) ? value.mechanism : undefined
    const synthetic = mechanism?.synthetic === true
    out.push({
      type: text(value.type, 200) ?? (synthetic ? "" : "Error"),
      value: text(value.value, 2000) ?? "",
      synthetic,
      handled: typeof mechanism?.handled === "boolean" ? mechanism.handled : undefined,
      mechanism: text(mechanism?.type, 80),
      frames: framesOf(value.stacktrace),
    })
  }
  // Native crashes can put the stack on the crashed thread and leave the exception bare.
  const first = out[0]
  if (first && first.frames.length === 0) {
    const threads = listOf(raw.threads).filter(isRecord)
    const thread =
      threads.find((t) => t.crashed === true) ?? threads.find((t) => t.current === true)
    const frames = framesOf(thread?.stacktrace ?? raw.stacktrace)
    if (frames.length > 0) out[0] = { ...first, frames }
  }
  return out
}

function messageOf(raw: Record<string, unknown>): string | undefined {
  for (const candidate of [raw.message, raw.logentry]) {
    if (typeof candidate === "string" && candidate !== "") return candidate.slice(0, 2000)
    if (isRecord(candidate)) {
      const formatted = text(candidate.formatted, 2000) ?? text(candidate.message, 2000)
      if (formatted) return formatted
    }
  }
  return undefined
}

function tagsOf(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {}
  const add = (key: unknown, value: unknown) => {
    const k = text(key, 64)
    const v = text(value, 200)
    if (k && v !== undefined && Object.keys(out).length < MAX_TAGS) out[k] = v
  }
  if (Array.isArray(raw)) {
    for (const pair of raw) if (Array.isArray(pair)) add(pair[0], pair[1])
  } else if (isRecord(raw)) {
    for (const [key, value] of Object.entries(raw)) add(key, value)
  }
  return out
}

/** Seconds since the epoch (possibly fractional) or an ISO-8601 string, as milliseconds. */
export function timestampMs(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return Math.round(value * 1000)
  if (typeof value === "string" && value !== "") {
    const numeric = Number(value)
    if (Number.isFinite(numeric)) return Math.round(numeric * 1000)
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return undefined
}

function nameAndVersion(context: unknown): string | undefined {
  if (!isRecord(context)) return undefined
  const name = text(context.name, 60)
  const version = text(context.version, 40)
  return name ? (version ? `${name} ${version}` : name) : undefined
}

function debugImagesOf(raw: unknown): DebugImage[] {
  const images = isRecord(raw) && Array.isArray(raw.images) ? raw.images : []
  const out: DebugImage[] = []
  for (const image of images) {
    if (!isRecord(image)) continue
    const debugId = text(image.debug_id, 64) ?? text(image.uuid, 64)
    if (!debugId) continue
    out.push({
      type: text(image.type, 24) ?? "unknown",
      debugId: debugId.toLowerCase(),
      codeFile: text(image.code_file, 500),
    })
    if (out.length >= 400) break
  }
  return out
}

function firstLine(value: string, max: number): string {
  const line = value.split("\n", 1)[0]!.trim()
  return line.length > max ? `${line.slice(0, max - 1)}…` : line
}

function titleOf(exceptions: ReadonlyArray<ExceptionValue>, message: string | undefined): string {
  const thrown = exceptions[0]
  if (thrown && thrown.type !== "") {
    const value = firstLine(thrown.value, 200)
    return value ? `${thrown.type}: ${value}` : thrown.type
  }
  const said = message ?? thrown?.value
  return said ? firstLine(said, 200) : "<no message>"
}

function culpritOf(
  exceptions: ReadonlyArray<ExceptionValue>,
  transaction: string | undefined,
): string | undefined {
  const frames = exceptions[0]?.frames ?? []
  const frame = frames.find((f) => f.inApp) ?? frames[0]
  if (!frame) return transaction
  const where = frame.file ?? frame.module ?? frame.package
  if (frame.fn && where) return `${frame.fn} (${where})`
  return frame.fn ?? where ?? transaction
}

export interface NormalizeOptions {
  /** The current time in milliseconds, for clamping the event's own clock. */
  readonly now: number
  /** The envelope header's `event_id`, used when the payload has none. */
  readonly envelopeEventId?: unknown
}

const EVENT_ID = /^[0-9a-f]{32}$/

function eventIdOf(raw: Record<string, unknown>, fallback: unknown): string {
  for (const candidate of [raw.event_id, fallback]) {
    if (typeof candidate !== "string") continue
    const id = candidate.replace(/-/g, "").toLowerCase()
    if (EVENT_ID.test(id)) return id
  }
  return crypto.randomUUID().replace(/-/g, "")
}

/**
 * Reduce a Sentry event payload to an `IntakeEvent`. Run it on the scrubbed payload. It accepts
 * anything an SDK might send and only throws `EventError` when the payload is not an object.
 */
export function normalizeEvent(raw: unknown, options: NormalizeOptions): IntakeEvent {
  if (!isRecord(raw)) throw new EventError("the event payload is not a JSON object")

  const exceptions = exceptionsOf(raw)
  const message = messageOf(raw)
  const transaction = text(raw.transaction, 200)
  const contexts = isRecord(raw.contexts) ? raw.contexts : {}
  const device = isRecord(contexts.device) ? contexts.device : undefined
  const sdk = isRecord(raw.sdk) ? raw.sdk : undefined
  const user = isRecord(raw.user) ? raw.user : undefined

  const sent = timestampMs(raw.timestamp)
  const timestamp =
    sent !== undefined && sent >= options.now - MAX_AGE_MS && sent <= options.now + MAX_FUTURE_MS
      ? sent
      : options.now

  const level = typeof raw.level === "string" ? raw.level.toLowerCase() : ""
  const unhandled = exceptions[0]?.handled === false
  const fingerprint = Array.isArray(raw.fingerprint)
    ? raw.fingerprint.map((part) => text(part, 200) ?? "").filter((part) => part !== "")
    : []
  const sdkName = text(sdk?.name, 80)
  const sdkVersion = text(sdk?.version, 40)

  return {
    eventId: eventIdOf(raw, options.envelopeEventId),
    timestamp,
    level: LEVELS.has(level) ? (level as Level) : unhandled ? "fatal" : "error",
    platform: text(raw.platform, 40) ?? "other",
    release: text(raw.release, 200),
    dist: text(raw.dist, 64),
    environment: text(raw.environment, 64),
    transaction,
    message,
    exceptions,
    fingerprint: fingerprint.length > 0 ? fingerprint.slice(0, 16) : undefined,
    tags: tagsOf(raw.tags),
    userId: text(user?.id, 128),
    sdk: sdkName && sdkVersion ? { name: sdkName, version: sdkVersion } : undefined,
    os: nameAndVersion(contexts.os),
    device: text(device?.model, 80) ?? text(device?.family, 80),
    runtime: nameAndVersion(contexts.runtime),
    debugImages: debugImagesOf(raw.debug_meta),
    title: titleOf(exceptions, message),
    culprit: culpritOf(exceptions, transaction),
  }
}
