import { Badge } from "@cloudflare/kumo"
import type { Outcome } from "@kvwn/core/api/schema"

type Variant = "success" | "error" | "warning" | "neutral" | "blue" | "orange" | "purple"

const OUTCOME: Record<Outcome, Variant> = {
  ok: "success",
  exception: "error",
  exceededCpu: "warning",
  exceededMemory: "warning",
  canceled: "neutral",
  unknown: "neutral",
}

/** Outcome coloured like the CLI: green ok, red exception, amber limits, grey the rest. */
export const OutcomeBadge = ({ outcome }: { outcome: Outcome }) => (
  <Badge variant={OUTCOME[outcome]} appearance="dot">
    {outcome}
  </Badge>
)

const LEVEL: Record<string, Variant> = {
  error: "error",
  warn: "warning",
  warning: "warning",
  info: "blue",
  debug: "neutral",
  log: "neutral",
}

export const LevelBadge = ({ level }: { level: string }) => (
  <Badge variant={LEVEL[level] ?? "neutral"}>{level}</Badge>
)

/** HTTP status coloured by class; nothing for non-fetch triggers. */
export const StatusText = ({ status }: { status: number | undefined }) => {
  if (status === undefined) return <span className="text-kumo-subtle">-</span>
  const tone =
    status >= 500 ? "text-kumo-danger" : status >= 400 ? "text-kumo-warning" : "text-kumo-default"
  return <span className={`font-mono tabular-nums ${tone}`}>{status}</span>
}
