import { Banner, Button, ClipboardText, Dialog, Input, Text } from "@cloudflare/kumo"
import type { BundleResult } from "@kvwn/core/api/schema"
import { WarningCircleIcon, XIcon } from "@phosphor-icons/react"
import { useMutation } from "@tanstack/react-query"
import { useEffect, useState } from "react"
import { api } from "../lib/api.ts"
import { bundleRequest, type InvocationFilters } from "../lib/filters.ts"
import { InvocationFilterBar } from "./InvocationFilterBar.tsx"

export interface BundlePreview {
  readonly invocations?: number | undefined
  readonly errorGroups?: number | undefined
}

export interface BundleDialogProps {
  readonly worker: string
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  /** Pre-fills the dialog's own copy of the filters when it opens. */
  readonly filters: InvocationFilters
  readonly preview: BundlePreview
}

const DEFAULT_LIMIT = 200
const DEFAULT_TOP = 10

export const agentPrompt = (dir: string) =>
  `Read the bundle at ${dir}/README.md and diagnose the failing route.`

const NumberInput = ({
  label,
  value,
  onChange,
}: {
  label: string
  value: number
  onChange: (n: number) => void
}) => (
  <div className="flex items-center gap-2 text-sm">
    <span className="text-kumo-subtle">{label}</span>
    <span className="w-24">
      <Input
        size="sm"
        type="number"
        min={1}
        value={String(value)}
        aria-label={label}
        onChange={(e) => {
          const n = Number(e.target.value)
          if (Number.isFinite(n) && n > 0) onChange(n)
        }}
      />
    </span>
  </div>
)

const Result = ({ result }: { result: BundleResult }) => (
  <div className="flex flex-col gap-4">
    <div className="flex flex-col gap-1">
      <Text variant="secondary" size="xs">
        Bundle directory
      </Text>
      <ClipboardText size="sm" text={result.dir} className="font-mono" />
    </div>
    <Text variant="secondary" size="sm">
      {result.stats.invocations} invocations, {result.stats.errorGroups} error groups,{" "}
      {result.stats.resolvedFrames} resolved / {result.stats.unresolvedFrames} raw frames,{" "}
      {result.stats.snippets} snippets.
    </Text>
    {result.checks.length > 0 ? (
      <div className="flex flex-col gap-1">
        <Text variant="heading" as="h4">
          Start here
        </Text>
        <ul className="list-disc space-y-1 pl-5 text-sm">
          {result.checks.map((c) => (
            <li key={c}>{c}</li>
          ))}
        </ul>
      </div>
    ) : null}
    <div className="flex flex-col gap-1">
      <Text variant="secondary" size="xs">
        Paste into an agent session
      </Text>
      <ClipboardText size="sm" text={agentPrompt(result.dir)} />
    </div>
  </div>
)

export const BundleDialog = ({
  worker,
  open,
  onOpenChange,
  filters,
  preview,
}: BundleDialogProps) => {
  const [local, setLocal] = useState<InvocationFilters>(filters)
  const [limit, setLimit] = useState(DEFAULT_LIMIT)
  const [top, setTop] = useState(DEFAULT_TOP)
  const create = useMutation({
    mutationFn: (body: ReturnType<typeof bundleRequest>) => api.bundle(worker, body),
  })

  // Re-seed from the page's filters each time the dialog opens.
  const { reset } = create
  useEffect(() => {
    if (open) {
      setLocal(filters)
      reset()
    }
  }, [open, filters, reset])

  const previewLine = `~${preview.invocations ?? "?"} invocations, ${preview.errorGroups ?? "?"} error groups in window`

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog size="xl" className="p-6">
        <div className="mb-4 flex items-start justify-between gap-4">
          <div className="flex flex-col gap-1">
            <Dialog.Title className="text-lg font-semibold">
              Bundle <span className="font-mono">{worker}</span>
            </Dialog.Title>
            <Dialog.Description className="text-sm text-kumo-subtle">
              Writes invocations, error groups, deploys, config and resolved source into a directory
              an agent can read.
            </Dialog.Description>
          </div>
          <Dialog.Close
            render={
              <Button
                variant="ghost"
                shape="square"
                size="sm"
                icon={<XIcon />}
                aria-label="Close"
              />
            }
          />
        </div>

        {create.data ? (
          <Result result={create.data} />
        ) : (
          <div className="flex flex-col gap-4">
            <InvocationFilterBar filters={local} onChange={setLocal} />
            <div className="flex flex-wrap items-center gap-4">
              <NumberInput label="Max invocations" value={limit} onChange={setLimit} />
              <NumberInput label="Top error groups" value={top} onChange={setTop} />
            </div>
            <Text variant="secondary" size="sm">
              {previewLine}
            </Text>
            {create.error ? (
              <Banner
                variant="error"
                size="sm"
                icon={<WarningCircleIcon weight="fill" />}
                title="Bundle failed"
                description={create.error.message}
              />
            ) : null}
            <div className="flex justify-end gap-2">
              <Dialog.Close
                render={
                  <Button variant="secondary" size="sm">
                    Cancel
                  </Button>
                }
              />
              <Button
                variant="primary"
                size="sm"
                loading={create.isPending}
                onClick={() => create.mutate(bundleRequest(local, { limit, top }))}
              >
                Create
              </Button>
            </div>
          </div>
        )}
      </Dialog>
    </Dialog.Root>
  )
}
