import { AnyMap, originalPositionFor } from "@jridgewell/trace-mapping"
import { isRecord, sha256Hex } from "@kvwn/intake"
import type { SourceMapFile, SymbolicatedFrame } from "./api-types.ts"
import type { Env } from "./env.ts"
import { gunzipText, gzipJson } from "./gzip.ts"

export const MAX_SOURCE_MAP_BYTES = 12 * 1024 * 1024

function normalizePath(value: string): string {
  const path = URL.parse(value)?.pathname ?? value.split(/[?#]/, 1)[0] ?? ""
  return path.replace(/\\/g, "/").replace(/^(?:\.\/|\/)+/, "")
}

function asDebugId(value: unknown): string | null {
  return typeof value === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value)
    ? value.toLowerCase()
    : null
}

function sourceMap(value: unknown, depth = 0): value is Record<string, unknown> {
  if (!isRecord(value) || value.version !== 3 || depth > 4) return false
  if (Array.isArray(value.sections)) {
    return value.sections.length > 0 && value.sections.every((section) =>
      isRecord(section) && isRecord(section.offset) &&
      typeof section.offset.line === "number" && section.offset.line >= 0 &&
      typeof section.offset.column === "number" && section.offset.column >= 0 &&
      sourceMap(section.map, depth + 1),
    )
  }
  return typeof value.mappings === "string" && Array.isArray(value.sources)
}

const sourceMapFields = `project_id AS projectId, environment, release, path, debug_id AS debugId,
  bytes, uploaded_at AS uploadedAt`

export async function storeSourceMap(
  env: Env,
  projectId: number,
  environment: string,
  release: string,
  path: string,
  bytes: Uint8Array,
  now: number,
): Promise<SourceMapFile | undefined> {
  const json = new TextDecoder().decode(bytes)
  let map: unknown
  try {
    map = JSON.parse(json)
  } catch {
    return
  }
  const served = normalizePath(path)
  if (!served || !sourceMap(map)) return
  const debugId = asDebugId(map.debug_id ?? map.debugId)
  const key = `sourcemaps/${projectId}/${environment}/${await sha256Hex(json)}.map.gz`
  await env.EVENTS.put(key, await gzipJson(map))
  return (await env.DB.prepare(`
    INSERT INTO source_maps (project_id, environment, release, path, debug_id, object_key, bytes, uploaded_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (project_id, environment, release, path) DO UPDATE SET
      debug_id = excluded.debug_id, object_key = excluded.object_key,
      bytes = excluded.bytes, uploaded_at = excluded.uploaded_at
    RETURNING ${sourceMapFields}
  `)
    .bind(projectId, environment, release, served, debugId, key, bytes.byteLength, now)
    .first<SourceMapFile>()) ?? undefined
}

export async function listSourceMaps(
  env: Env,
  projectId: number,
  environment: string | null,
  release: string | null,
): Promise<SourceMapFile[]> {
  const { results } = await env.DB.prepare(`
    SELECT ${sourceMapFields}
    FROM source_maps WHERE project_id = ? AND (? IS NULL OR environment = ?) AND (? IS NULL OR release = ?)
    ORDER BY uploaded_at DESC, path LIMIT 200
  `).bind(projectId, environment, environment, release, release).all<SourceMapFile>()
  return results
}

interface Candidate {
  readonly exception: number
  readonly frame: number
  readonly path: string
  readonly debugId: string | null
  readonly line: number
  readonly column: number
}

function mapCandidates(event: Record<string, unknown>): Candidate[] {
  if (!isRecord(event.exception) || !Array.isArray(event.exception.values)) return []
  const images =
    isRecord(event.debug_meta) && Array.isArray(event.debug_meta.images) ? event.debug_meta.images : []
  const debugIds = new Map<string, string>()
  for (const image of images) {
    if (!isRecord(image) || typeof image.code_file !== "string") continue
    const id = asDebugId(image.debug_id)
    if (id) debugIds.set(normalizePath(image.code_file), id)
  }
  const candidates: Candidate[] = []
  for (let exception = event.exception.values.length - 1; exception >= 0; exception--) {
    const value: unknown = event.exception.values[exception]
    if (!isRecord(value) || !isRecord(value.stacktrace) || !Array.isArray(value.stacktrace.frames))
      continue
    const frames: unknown[] = value.stacktrace.frames
    for (let frame = frames.length - 1; frame >= 0; frame--) {
      const data = frames[frame]
      if (!isRecord(data) || typeof data.lineno !== "number" ||
          !Number.isSafeInteger(data.lineno) || data.lineno < 1) continue
      const file = typeof data.abs_path === "string" ? data.abs_path : data.filename
      if (typeof file !== "string" || !file) continue
      const path = normalizePath(file)
      candidates.push({
        exception, frame, path, debugId: debugIds.get(path) ?? null, line: data.lineno,
        column: typeof data.colno === "number" ? Math.max(0, data.colno - 1) : 0,
      })
      if (candidates.length === 20) return candidates
    }
  }
  return candidates
}

export async function symbolicate(
  env: Env,
  projectId: number,
  environment: string,
  release: string | null,
  event: Record<string, unknown>,
): Promise<SymbolicatedFrame[]> {
  const frames = mapCandidates(event)
  if (!frames.length) return []
  const paths = [...new Set(frames.map((frame) => frame.path))]
  const ids = [...new Set(frames.flatMap((frame) => frame.debugId ? [frame.debugId] : []))]
  const queryMarks = (values: string[]) => values.map(() => "?").join(", ")
  const { results } = await env.DB.prepare(`
    SELECT path, release, debug_id AS debugId, object_key AS objectKey, bytes FROM source_maps
    WHERE project_id = ? AND environment = ?
      AND ((release = ? AND path IN (${queryMarks(paths)}))
        ${ids.length ? `OR debug_id IN (${queryMarks(ids)})` : ""})
    ORDER BY uploaded_at DESC, release, path
  `).bind(projectId, environment, release, ...paths, ...ids).all<{
    path: string; release: string; debugId: string | null; objectKey: string; bytes: number
  }>()
  const maps = new Map<string, ReturnType<typeof AnyMap> | null>()
  const out: SymbolicatedFrame[] = []
  let loadedBytes = 0
  for (const frame of frames) {
    const match = (frame.debugId && results.find((row) => row.debugId === frame.debugId)) ||
      results.find((row) => row.release === release && row.path === frame.path)
    if (!match) continue
    try {
      let map = maps.get(match.objectKey)
      if (map === undefined && maps.size < 4 && loadedBytes + match.bytes <= MAX_SOURCE_MAP_BYTES) {
        const object = await env.EVENTS.get(match.objectKey)
        map = object ? AnyMap(await gunzipText(new Uint8Array(await object.arrayBuffer()))) : null
        loadedBytes += match.bytes
        maps.set(match.objectKey, map)
      }
      if (!map) continue
      const position = originalPositionFor(map, { line: frame.line, column: frame.column })
      if (!position.source || position.line === null || position.column === null) continue
      out.push({
        exception: frame.exception, frame: frame.frame, filename: position.source,
        line: position.line, column: position.column + 1, function: position.name,
      })
    } catch {
      // An expired or invalid artifact should not hide the original stack.
      maps.set(match.objectKey, null)
    }
  }
  return out
}
