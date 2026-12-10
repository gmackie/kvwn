import type { Severity } from "./rows/row.ts"

/** Hex colours: OpenTUI takes CSS colour input, and hex leaves nothing to the terminal's palette. */
export const palette = {
  bad: "#ef4444",
  warn: "#eab308",
  unknown: "#6b7280",
  dim: "#8b949e",
  accent: "#22d3ee",
  brand: "#4ade80",
  selectionBg: "#264f78",
  selectionFg: "#ffffff",
} as const

export type Color = string

/**
 * Colour is a hint, never the only signal: NO_COLOR terminals and colour-blind readers get the
 * same information from the severity mark and the numbers themselves.
 */
export const severityColor = (s: Severity): Color | undefined => {
  switch (s) {
    case "bad":
      return palette.bad
    case "warn":
      return palette.warn
    case "unknown":
      return palette.unknown
    default:
      return undefined
  }
}

/**
 * `{ fg }` when there is a colour, `{}` when there is not.
 *
 * The repo compiles with `exactOptionalPropertyTypes`, so `fg: undefined` is not the same as
 * omitting it. Spreading this keeps "use the terminal default" expressible.
 */
export const fgProp = (c: Color | undefined): { fg?: Color } => (c ? { fg: c } : {})

/** A one-character gutter so severity survives a monochrome terminal. */
export const severityMark = (s: Severity): string => {
  switch (s) {
    case "bad":
      return "!"
    case "warn":
      return "·"
    case "unknown":
      return "?"
    default:
      return " "
  }
}
