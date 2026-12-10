import { Input, Select } from "@cloudflare/kumo"
import type { StatusFilter } from "@kvwn/core/api/schema"
import { useEffect, useState } from "react"
import {
  type InvocationFilters,
  RANGE_PRESETS,
  type Range,
  STATUS_OPTIONS,
} from "../lib/filters.ts"

export interface InvocationFilterBarProps {
  readonly filters: InvocationFilters
  readonly onChange: (next: InvocationFilters) => void
}

const RANGE_LABEL: Record<Range, string> = {
  "15m": "Last 15m",
  "1h": "Last 1h",
  "6h": "Last 6h",
  "24h": "Last 24h",
  custom: "Custom (ISO)",
}

const STATUS_LABEL: Record<StatusFilter, string> = {
  any: "Any status",
  error: "Errors",
  "2xx": "2xx",
  "3xx": "3xx",
  "4xx": "4xx",
  "5xx": "5xx",
}

/** Text input that only commits on Enter or blur, so typing does not refetch per keystroke. */
const CommitInput = ({
  value,
  onCommit,
  placeholder,
  label,
  className,
}: {
  value: string
  onCommit: (v: string) => void
  placeholder: string
  label: string
  className?: string
}) => {
  const [draft, setDraft] = useState(value)
  useEffect(() => setDraft(value), [value])
  const commit = () => {
    if (draft !== value) onCommit(draft)
  }
  return (
    <div className={className}>
      <Input
        size="sm"
        value={draft}
        placeholder={placeholder}
        aria-label={label}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") commit()
        }}
      />
    </div>
  )
}

export const InvocationFilterBar = ({ filters, onChange }: InvocationFilterBarProps) => {
  const set = <K extends keyof InvocationFilters>(key: K, value: InvocationFilters[K]) =>
    onChange({ ...filters, [key]: value })

  return (
    <fieldset className="flex flex-wrap items-center gap-2 border-0 p-0" aria-label="Filters">
      <div className="w-36">
        <Select<Range>
          size="sm"
          aria-label="Time range"
          value={filters.range}
          items={RANGE_LABEL}
          onValueChange={(v) => {
            if (v) set("range", v)
          }}
        >
          {[...RANGE_PRESETS, "custom" as const].map((r) => (
            <Select.Option key={r} value={r}>
              {RANGE_LABEL[r]}
            </Select.Option>
          ))}
        </Select>
      </div>
      {filters.range === "custom" ? (
        <>
          <CommitInput
            className="w-56"
            label="Since (ISO timestamp)"
            placeholder="Since 2026-09-09T10:00:00Z"
            value={filters.since}
            onCommit={(v) => set("since", v)}
          />
          <CommitInput
            className="w-56"
            label="Until (ISO timestamp)"
            placeholder="Until 2026-09-09T11:00:00Z"
            value={filters.until}
            onCommit={(v) => set("until", v)}
          />
        </>
      ) : null}
      <div className="w-32">
        <Select<StatusFilter>
          size="sm"
          aria-label="Status"
          value={filters.status}
          items={STATUS_LABEL}
          onValueChange={(v) => {
            if (v) set("status", v)
          }}
        >
          {STATUS_OPTIONS.map((s) => (
            <Select.Option key={s} value={s}>
              {STATUS_LABEL[s]}
            </Select.Option>
          ))}
        </Select>
      </div>
      <CommitInput
        className="w-48"
        label="Path"
        placeholder="Path (e.g. /api/*)"
        value={filters.path}
        onCommit={(v) => set("path", v)}
      />
      <CommitInput
        className="w-48"
        label="Search logs"
        placeholder="Search logs"
        value={filters.search}
        onCommit={(v) => set("search", v)}
      />
      <CommitInput
        className="w-56"
        label="Request id"
        placeholder="Request id"
        value={filters.requestId}
        onCommit={(v) => set("requestId", v)}
      />
    </fieldset>
  )
}
