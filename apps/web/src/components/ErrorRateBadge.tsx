import { Badge } from "@cloudflare/kumo"
import { severity } from "../lib/fleet.ts"
import { percent } from "../lib/format.ts"

const VARIANT = { ok: "success", warn: "warning", bad: "error" } as const

/** Error % as a Kumo dot badge coloured by severity; "-" when no metrics exist yet. */
export const ErrorRateBadge = ({ rate }: { rate: number | undefined }) => {
  const sev = severity(rate)
  if (sev === "unknown") return <span className="text-kumo-subtle">-</span>
  return (
    <Badge variant={VARIANT[sev]} appearance="dot">
      {percent(rate)}
    </Badge>
  )
}
