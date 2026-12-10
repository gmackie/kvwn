import { isRecord } from "@kvwn/intake"
import type { Env, WaitUntil } from "./env.ts"
import { queueRuntimeError } from "./ingest.ts"
import { type Project, projectForEnvironment } from "./projects.ts"
import { scheduleFlush } from "./usage.ts"

export interface Trace {
  readonly scriptName?: string | null
  readonly outcome?: string
  readonly eventTimestamp?: number | null
  readonly exceptions?: readonly unknown[]
}

const resourceErrors = new Map([
  ["exceededCpu", "Worker exceeded its CPU limit"],
  ["exceededMemory", "Worker exceeded its memory limit"],
])

function exceptionEvent(value: unknown, script: string, timestamp: number) {
  if (!isRecord(value)) return null
  const name = typeof value.name === "string" ? value.name.slice(0, 100) : "Error"
  const message = typeof value.message === "string" ? value.message.slice(0, 2000) : "Unhandled Worker exception"
  // Some traces carry V8 frames. Preserve source coordinates without retaining the raw stack.
  const stack = typeof value.stack === "string" ? value.stack : message
  const frames = stack.slice(0, 12_000).split("\n").flatMap((line) => {
    const match = /^\s*at (?:([^()]+?) \()?([^()]+):(\d+):(\d+)\)?$/.exec(line)
    if (!match?.[2]) return []
    return [{
      function: match[1],
      filename: match[2].split(/[?#]/, 1)[0],
      lineno: Number(match[3]),
      colno: Number(match[4]),
    }]
  }).slice(0, 20).reverse()
  return {
    platform: "javascript",
    level: "error",
    timestamp: timestamp / 1000,
    tags: { worker: script, source: "cloudflare-tail" },
    exception: { values: [{
      type: name, value: message.split("\n    at ", 1)[0], mechanism: { type: "cloudflare-tail", handled: false },
      stacktrace: { frames },
    }] },
  }
}

export async function captureTail(traces: readonly Trace[], env: Env, ctx: WaitUntil, now = Date.now()) {
  const projects = new Map<string, Project | undefined>()
  try {
    for (const trace of traces) {
      const { scriptName: script } = trace
      if (!script) continue
      const limitError = trace.outcome ? resourceErrors.get(trace.outcome) : undefined
      const exceptions = trace.exceptions?.length
        ? trace.exceptions.slice(0, 5)
        : limitError ? [{ name: "WorkersRuntimeError", message: limitError }] : []
      if (!exceptions.length) continue

      if (!projects.has(script)) {
        const binding = await env.DB.prepare(`
          SELECT project_id AS projectId, environment FROM worker_metrics_bindings WHERE script = ?
        `).bind(script).first<{ projectId: number; environment: string }>()
        projects.set(script, binding ? await projectForEnvironment(env.DB, binding.projectId, binding.environment) : undefined)
      }
      const project = projects.get(script)
      if (!project) continue

      for (const exception of exceptions) {
        const payload = exceptionEvent(exception, script, trace.eventTimestamp ?? now)
        if (payload) await queueRuntimeError(payload, project, env, now)
      }
    }
  } finally {
    scheduleFlush(env.DB, ctx, now)
  }
}
