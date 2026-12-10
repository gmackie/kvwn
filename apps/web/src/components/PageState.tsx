import { Banner, Button, Loader } from "@cloudflare/kumo"
import { WarningCircleIcon } from "@phosphor-icons/react"

export const Loading = ({ label = "Loading" }: { label?: string }) => (
  <div className="flex items-center justify-center gap-3 py-24 text-kumo-subtle" role="status">
    <Loader />
    <span className="text-sm">{label}…</span>
  </div>
)

export const ErrorState = ({
  title,
  error,
  onRetry,
}: {
  title: string
  error: unknown
  onRetry?: () => void
}) => (
  <Banner
    variant="error"
    icon={<WarningCircleIcon weight="fill" />}
    title={title}
    description={error instanceof Error ? error.message : String(error)}
    action={
      onRetry ? (
        <Button size="sm" variant="secondary" onClick={onRetry}>
          Retry
        </Button>
      ) : undefined
    }
  />
)
