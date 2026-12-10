/**
 * Display formatting for the monitor.
 *
 * Columns are narrow and refresh constantly, so every value is rendered to a fixed, short form —
 * a number whose width jitters between frames is hard to read at a glance.
 */

/** `938`, `12.4k`, `1.6M`, `1.62B`. Scaled units keep one decimal below 10. */
export const count = (n: number | undefined): string => {
  if (n === undefined) return "-"
  if (!Number.isFinite(n)) return "-"
  const abs = Math.abs(n)
  if (abs < 1000) return String(Math.round(n))
  const units: ReadonlyArray<readonly [number, string]> = [
    [1e12, "T"],
    [1e9, "B"],
    [1e6, "M"],
    [1e3, "k"],
  ]
  for (const [scale, suffix] of units) {
    if (abs >= scale) {
      const v = n / scale
      return `${Math.abs(v) < 10 ? v.toFixed(1) : String(Math.round(v))}${suffix}`
    }
  }
  return String(Math.round(n))
}

/** `512B`, `12KB`, `116MB`, `1.9GB`. */
export const bytes = (n: number | undefined): string => {
  if (n === undefined || !Number.isFinite(n)) return "-"
  const units: ReadonlyArray<readonly [number, string]> = [
    [1024 ** 4, "TB"],
    [1024 ** 3, "GB"],
    [1024 ** 2, "MB"],
    [1024, "KB"],
  ]
  for (const [scale, suffix] of units) {
    if (Math.abs(n) >= scale) {
      const v = n / scale
      return `${Math.abs(v) < 10 ? v.toFixed(1) : String(Math.round(v))}${suffix}`
    }
  }
  return `${Math.round(n)}B`
}

/** `0.7ms`, `184ms`, `7.8s`, `9m18s`, `2h`. Input is milliseconds. */
export const duration = (ms: number | undefined): string => {
  if (ms === undefined || !Number.isFinite(ms)) return "-"
  if (ms < 1) return `${Math.round(ms * 100) / 100}ms`
  if (ms < 1000) return `${Math.round(ms * 10) / 10}ms`.replace(".0ms", "ms")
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

/** A rate given as a fraction: `0%`, `2.6%`, `100%`. */
export const percent = (ratio: number | undefined): string => {
  if (ratio === undefined || !Number.isFinite(ratio)) return "-"
  const pct = ratio * 100
  if (pct === 0) return "0%"
  if (pct < 0.1) return "<0.1%"
  return `${pct < 10 ? pct.toFixed(1) : String(Math.round(pct))}%`
}

/** How long ago an epoch-ms instant was: `4s`, `3m`, `2h`, `5d`. */
export const ago = (ms: number | undefined, now: number): string => {
  if (ms === undefined || !Number.isFinite(ms)) return "-"
  return duration(Math.max(0, now - ms))
}

/** Cut to `max` columns, marking the cut so a truncated name never reads as a real one. */
export const clip = (s: string, max: number): string =>
  s.length <= max ? s : `${s.slice(0, Math.max(0, max - 1))}…`
