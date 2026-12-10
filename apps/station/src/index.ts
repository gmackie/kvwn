import { ingestTarget } from "@kvwn/intake"
import { STATION_VERSION, handleApi } from "./api.ts"
import { handleQueue } from "./consumer.ts"
import { dashboard } from "./dashboard.ts"
import type { Env, MessageBatch, StationMessage, WaitUntil } from "./env.ts"
import { cleanRawEvents } from "./environment-policy.ts"
import { readiness, recordHeartbeat } from "./heartbeat.ts"
import { cleanIncidentCounters, detectChangeSpikes } from "./incidents.ts"
import { evaluateInsightsIfDue } from "./insights.ts"
import { handleIngest } from "./ingest.ts"
import { cleanJobHistory, detectOverdueJobs } from "./jobs.ts"
import { handleMcp } from "./mcp.ts"
import { cleanMonitoringHistory, deliverAlerts, probeMonitors } from "./monitoring.ts"
import { collectResourceMetrics } from "./resource-metrics.ts"
import { captureTail, type Trace } from "./tail-capture.ts"
import { alertReleaseHealth } from "./releases.ts"
import { evaluateWorkerBurn } from "./worker-budgets.ts"
import { collectWorkerMetrics } from "./worker-metrics.ts"
import { queueWeeklyInsights } from "./weekly-insights.ts"

export default {
  tail(traces: readonly Trace[], env: Env, ctx: WaitUntil): void {
    ctx.waitUntil(captureTail(traces, env, ctx))
  },

  async fetch(request: Request, env: Env, ctx: WaitUntil): Promise<Response> {
    const url = new URL(request.url)
    const target = ingestTarget(url.pathname)
    if (target) {
      try {
        return await handleIngest(request, env, ctx, target)
      } catch (error) {
        // Never a stack trace to the internet. The message goes to the Worker's own log, which
        // kvwn's Fleet view reads; it names what failed and carries nothing from the request.
        console.error("kvwn: ingest failed", error instanceof Error ? error.message : error)
        return new Response(JSON.stringify({ detail: "internal error" }), {
          status: 500,
          headers: { "content-type": "application/json", "access-control-allow-origin": "*" },
        })
      }
    }
    if (url.pathname.startsWith("/v1/")) return handleApi(request, env, ctx)
    if (url.pathname === "/mcp") return handleMcp(request, env, ctx)
    if (url.pathname === "/app" || url.pathname.startsWith("/app/")) {
      return dashboard(request, env, ctx)
    }
    if (url.pathname === "/health/ready" && request.method === "GET") {
      return readiness(env.DB, Date.now())
    }
    if (url.pathname === "/health") {
      return new Response(JSON.stringify({ ok: true, version: STATION_VERSION }), {
        headers: { "content-type": "application/json" },
      })
    }
    return new Response("not found", { status: 404 })
  },

  async queue(batch: MessageBatch<StationMessage>, env: Env): Promise<void> {
    await handleQueue(batch, env)
  },

  async scheduled(controller: { scheduledTime: number }, env: Env): Promise<void> {
    const { scheduledTime } = controller
    const minute = new Date(scheduledTime).getUTCMinutes()
    const hourly = minute === 0
    const settled = minute >= 15 && minute % 5 === 0
    const metrics = collectWorkerMetrics(env, scheduledTime)
    const resources = settled ? collectResourceMetrics(env, scheduledTime) : undefined
    const insights = Promise.allSettled([metrics, resources]).then(() =>
      evaluateInsightsIfDue(env.DB, scheduledTime),
    )
    const results = await Promise.allSettled([
      probeMonitors(env, scheduledTime),
      detectOverdueJobs(env.DB, scheduledTime),
      hourly ? cleanRawEvents(env, scheduledTime).then(() => cleanMonitoringHistory(env.DB, scheduledTime)) : undefined,
      hourly ? alertReleaseHealth(env.DB, scheduledTime) : undefined,
      hourly ? cleanJobHistory(env.DB, scheduledTime) : undefined,
      minute % 5 === 0 ? detectChangeSpikes(env.DB, scheduledTime) : undefined,
      hourly ? cleanIncidentCounters(env.DB, scheduledTime) : undefined,
      hourly ? insights.then(() => queueWeeklyInsights(env.DB, scheduledTime)) : insights,
      settled ? metrics.then(() => evaluateWorkerBurn(env.DB, scheduledTime)) : metrics,
      resources,
    ])
    await deliverAlerts(env, Date.now())
    const [probes, jobs] = results
    if (probes.status === "fulfilled" && jobs.status === "fulfilled") {
      await recordHeartbeat(env.DB, scheduledTime)
    }
    if (results.some((result) => result.status === "rejected")) {
      throw new Error("KVWN scheduled monitoring failed")
    }
  },
}
