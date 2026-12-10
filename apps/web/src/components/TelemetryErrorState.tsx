import { Banner, Button, Empty, LayerCard } from "@cloudflare/kumo"
import { EyeSlashIcon, KeyIcon } from "@phosphor-icons/react"
import { ApiError } from "../lib/api.ts"
import { ErrorState } from "./PageState.tsx"

export interface TelemetryErrorStateProps {
  readonly worker: string
  readonly error: unknown
  readonly onRetry?: (() => void) | undefined
}

export const TOKEN_HINT =
  "Create an API token with the Workers Observability: Read permission and export it as CLOUDFLARE_API_TOKEN before starting kvwn ui. Wrangler's OAuth login does not carry that scope."

/** Fleet banner shown when `/api/workers` came back without stats. */
export const TelemetryUnavailableBanner = () => (
  <Banner
    variant="alert"
    icon={<KeyIcon weight="fill" />}
    title="Fleet metrics need an API token with Workers Observability: Read"
    description={TOKEN_HINT}
  />
)

/**
 * The three ways a telemetry request fails, each with its own fix: 409 (Workers Logs off) shows
 * the wrangler snippet, 502 with `authRequired` shows the token instructions, anything else is
 * the generic error with a retry.
 */
export const TelemetryErrorState = ({ worker, error, onRetry }: TelemetryErrorStateProps) => {
  if (error instanceof ApiError && error.tag === "ObservabilityDisabledError") {
    return (
      <LayerCard>
        <Empty
          icon={<EyeSlashIcon size={48} className="text-kumo-inactive" />}
          title={`Observability is off for ${worker}`}
          description={
            error.hint ??
            "Enable Workers Logs for this script and redeploy; historical invocations and errors need it."
          }
          commandLine={"[observability]\nenabled = true"}
        />
      </LayerCard>
    )
  }
  if (error instanceof ApiError && error.authRequired) {
    return (
      <Banner
        variant="alert"
        icon={<KeyIcon weight="fill" />}
        title="This view needs an API token with Workers Observability: Read"
        description={TOKEN_HINT}
        action={
          onRetry ? (
            <Button size="sm" variant="secondary" onClick={onRetry}>
              Retry
            </Button>
          ) : undefined
        }
      />
    )
  }
  return (
    <ErrorState
      title={`Could not load telemetry for ${worker}`}
      error={error}
      {...(onRetry ? { onRetry } : {})}
    />
  )
}
