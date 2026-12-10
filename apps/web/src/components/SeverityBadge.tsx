import { Badge } from "@cloudflare/kumo"
import type { Severity } from "@kvwn/core/api/schema"

const VARIANT = { ok: "success", warn: "warning", bad: "error" } as const
const LABEL = { ok: "healthy", warn: "attention", bad: "problem" } as const

/** The server's verdict on a row, with its reason as the tooltip. "-" when there is no data. */
export const SeverityBadge = ({
  severity,
  reason,
}: {
  severity: Severity
  reason?: string | undefined
}) => {
  if (severity === "unknown") {
    return (
      <span className="text-kumo-subtle" title="No data in the window">
        -
      </span>
    )
  }
  return (
    <span title={reason}>
      <Badge variant={VARIANT[severity]} appearance="dot">
        {LABEL[severity]}
      </Badge>
    </span>
  )
}
