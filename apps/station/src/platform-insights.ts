import type { Insight, ResourceMetricKind, ResourceMetricsSample } from "./api-types.ts"
import type { SqlDatabase } from "./env.ts"
import { DAY_MS, HOUR_MS, dayOf } from "./limits.ts"
import { settledWorkerHour } from "./worker-metrics.ts"

type Finding = Omit<Insight, "openedAt" | "lastSeenAt" | "closedAt">
type Metrics = ResourceMetricsSample["values"]

interface Series {
  readonly kind: ResourceMetricKind
  readonly id: string
  readonly name: string
  readonly app: string
  readonly environment: string
  readonly readings: Map<number, Metrics>
}

function checkQueue({ readings, id, name, app, environment }: Series, hour: number) {
  const first = readings.get(hour - 2 * HOUR_MS)?.backlog
  const middle = readings.get(hour - HOUR_MS)?.backlog
  const last = readings.get(hour)?.backlog
  if (first == null || middle == null || last == null) return null
  const key = `platform.queue.backlog/${id}`
  const growing = first < middle && middle < last && last - first >= 10
  const finding: Finding | null = growing ? {
    id: key, app, environment, subject: name, kind: "reliability",
    title: "Queue backlog rose across three hours",
    evidence: `Mean backlog rose from ${first} to ${middle} to ${last} messages over the last three complete hours.`,
  } : null
  return { key, finding }
}

function checkD1({ readings, id, name, app, environment }: Series, day: number) {
  const p90 = (values: Metrics | undefined) => {
    const queries = (values?.readQueries ?? 0) + (values?.writeQueries ?? 0)
    return queries >= 100 ? values?.queryP90Ms ?? null : null
  }
  const current = p90(readings.get(day))
  const previous = [...readings].flatMap(([start, values]) => {
    const latency = p90(values)
    return start < day && latency !== null ? [latency] : []
  }).sort((a, b) => a - b)
  if (current === null || previous.length < 3) return null
  const center = Math.floor(previous.length / 2)
  const median = previous.length % 2 === 0
    ? (previous[center - 1]! + previous[center]!) / 2
    : previous[center]!
  const key = `platform.d1.latency/${id}`
  const slower = current >= 2 * median && current - median >= 5
  const finding: Finding | null = slower ? {
    id: key, app, environment, subject: name, kind: "performance",
    title: "D1 query latency is above baseline",
    evidence: `Query-batch p90 was ${current} ms on ${new Date(day).toISOString().slice(0, 10)} UTC. ` +
      `The median daily p90 over ${previous.length} comparable days in the prior week was ${median} ms.`,
  } : null
  return { key, finding }
}

export async function platformFindings(db: SqlDatabase, now: number) {
  const hour = settledWorkerHour(now)
  const day = dayOf(now) - DAY_MS
  const { results } = await db.prepare(`
    WITH windows(kind, first, last) AS (
      VALUES ('queue', ?, ?), ('d1', ?, ?)
    )
    SELECT b.kind, b.resource_id AS id, b.name, b.environment, p.app_slug AS app,
      m.bucket, m.values_json AS valuesJson
    FROM windows w JOIN resource_metrics_collection c ON c.kind = w.kind AND c.completed_hour >= ?
    JOIN resource_metrics_samples m ON m.kind = w.kind AND m.bucket BETWEEN w.first AND w.last
    JOIN resource_metrics_bindings b ON b.kind = m.kind AND b.resource_id = m.resource_id
    JOIN projects p ON p.id = b.project_id
    WHERE w.kind = 'queue' OR c.attempted_at >= ?
  `).bind(hour - 2 * HOUR_MS, hour, day - 7 * DAY_MS, day, hour, day + DAY_MS + 15 * 60_000)
    .all<Omit<Series, "readings"> & { bucket: number; valuesJson: string }>()
  const byResource = new Map<string, Series>()
  for (const { bucket, valuesJson, ...binding } of results) {
    const key = `${binding.kind}/${binding.id}`
    let series = byResource.get(key)
    if (!series) {
      series = { ...binding, readings: new Map() }
      byResource.set(key, series)
    }
    series.readings.set(bucket, JSON.parse(valuesJson) as Metrics)
  }
  const findings: Finding[] = []
  const evaluated: string[] = []
  for (const series of byResource.values()) {
    const signal = series.kind === "queue" ? checkQueue(series, hour) : checkD1(series, day)
    if (!signal) continue
    evaluated.push(signal.key)
    if (signal.finding) findings.push(signal.finding)
  }
  return { findings, evaluated }
}
