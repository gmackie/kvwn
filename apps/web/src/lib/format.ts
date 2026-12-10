/** Pure formatting helpers; mirrors the CLI's `relativeTime` so both surfaces read the same. */

export const relativeTime = (iso: string | undefined, now: Date = new Date()): string => {
  if (!iso) return "-"
  const t = Date.parse(iso)
  if (Number.isNaN(t)) return iso
  const s = Math.max(0, Math.floor((now.getTime() - t) / 1000))
  if (s < 60) return `${s}s ago`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ago`
  const h = Math.floor(m / 60)
  if (h < 48) return `${h}h ago`
  const d = Math.floor(h / 24)
  return `${d}d ago`
}

export const percent = (ratio: number | undefined): string =>
  ratio === undefined ? "-" : `${(ratio * 100).toFixed(1)}%`

export const compact = (n: number | undefined): string => {
  if (n === undefined) return "-"
  if (n < 1000) return String(n)
  if (n < 1_000_000) return `${(n / 1000).toFixed(1)}k`
  return `${(n / 1_000_000).toFixed(1)}M`
}

export const shortId = (id: string | undefined): string => (id ? id.slice(0, 8) : "-")

export const absoluteTime = (iso: string | undefined): string => {
  if (!iso) return ""
  const t = Date.parse(iso)
  return Number.isNaN(t) ? iso : new Date(t).toLocaleString()
}

/** Milliseconds with a sensible unit: `0.4ms`, `12ms`, `1.20s`. */
export const formatMs = (ms: number | undefined): string => {
  if (ms === undefined) return "-"
  if (ms < 1) return `${ms.toFixed(1)}ms`
  if (ms < 1000) return `${Math.round(ms)}ms`
  return `${(ms / 1000).toFixed(2)}s`
}

/** One console.log argument the way devtools would print it. */
export const formatArg = (v: unknown): string => {
  if (typeof v === "string") return v
  if (v === undefined) return "undefined"
  try {
    return JSON.stringify(v)
  } catch {
    return String(v)
  }
}

/** `HH:MM:SS.mmm` in the viewer's local time. */
export const clockTime = (iso: string): string => {
  const t = Date.parse(iso)
  if (Number.isNaN(t)) return iso
  const d = new Date(t)
  const p = (n: number, w = 2) => String(n).padStart(w, "0")
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`
}

/** Binary units: `512B`, `12KB`, `116MB`, `1.9GB`. Matches the terminal monitor. */
export const bytes = (n: number | undefined): string => {
  if (n === undefined || !Number.isFinite(n)) return "-"
  const units: ReadonlyArray<readonly [number, string]> = [
    [1024 ** 4, "TB"],
    [1024 ** 3, "GB"],
    [1024 ** 2, "MB"],
    [1024, "KB"],
  ]
  for (const [scale, suffix] of units) {
    if (n >= scale) {
      const v = n / scale
      return `${v < 10 ? v.toFixed(1) : String(Math.round(v))}${suffix}`
    }
  }
  return `${Math.round(n)}B`
}

/** Human durations for waits and lag: `0.7ms`, `184ms`, `7.8s`, `9m17s`, `2h5m`. */
export const duration = (ms: number | undefined): string => {
  if (ms === undefined || !Number.isFinite(ms)) return "-"
  if (ms < 1000) return formatMs(ms)
  const s = ms / 1000
  if (s < 60) return `${s < 10 ? s.toFixed(1) : String(Math.round(s))}s`
  const m = Math.floor(s / 60)
  if (m < 60) {
    const rem = Math.round(s - m * 60)
    return rem === 0 ? `${m}m` : `${m}m${rem}s`
  }
  const h = Math.floor(m / 60)
  const remM = m - h * 60
  return remM === 0 ? `${h}h` : `${h}h${remM}m`
}
