import { Button, Dialog } from "@cloudflare/kumo"
import type { Invocation } from "@kvwn/core/api/schema"
import { XIcon } from "@phosphor-icons/react"
import { InvocationDetail } from "./InvocationDetail.tsx"

export interface InvocationDrawerProps {
  readonly worker: string
  readonly invocation: Invocation | undefined
  readonly onClose: () => void
}

/**
 * One invocation in a Kumo Dialog, pinned to the right edge so it reads as a drawer over the
 * list. `InvocationDetail` holds the content so tests can render it without the portal.
 */
export const InvocationDrawer = ({ worker, invocation, onClose }: InvocationDrawerProps) => (
  <Dialog.Root
    open={invocation !== undefined}
    onOpenChange={(open) => {
      if (!open) onClose()
    }}
  >
    <Dialog
      size="xl"
      className="fixed! top-0! right-0! bottom-0! left-auto! h-full! max-h-full! w-full! max-w-[48rem]! translate-x-0! translate-y-0! overflow-y-auto rounded-none! p-6"
    >
      <div className="mb-4 flex items-start justify-between gap-4">
        <Dialog.Title className="text-lg font-semibold">
          <span className="font-mono">{invocation?.requestId ?? ""}</span>
        </Dialog.Title>
        <Dialog.Close
          render={
            <Button variant="ghost" shape="square" size="sm" icon={<XIcon />} aria-label="Close" />
          }
        />
      </div>
      <Dialog.Description className="sr-only">Invocation details</Dialog.Description>
      {invocation ? <InvocationDetail worker={worker} invocation={invocation} /> : null}
    </Dialog>
  </Dialog.Root>
)
