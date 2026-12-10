// @vitest-environment jsdom
import type { D1Row, QueueRow } from "@kvwn/core/api/schema"
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react"
import { afterEach, describe, expect, it } from "vitest"
import { D1Table } from "../src/components/D1Table.tsx"
import { QueuesTable } from "../src/components/QueuesTable.tsx"
import { bytes, duration } from "../src/lib/format.ts"
import { filterByName, sortBySeverity } from "../src/lib/severity.ts"

afterEach(cleanup)

const queue = (over: Partial<QueueRow> & { name: string }): QueueRow => ({
  id: over.name,
  producers: [],
  consumers: ["worker"],
  severity: "ok",
  ...over,
})

const queues: ReadonlyArray<QueueRow> = [
  queue({ name: "ingest", backlog: 0, lagMs: 7_800, writes: 2050, deletes: 2130, dlq: 0 }),
  queue({
    name: "orphan-dlq",
    consumers: [],
    backlog: 14,
    oldestMessageAt: "2026-09-27T11:30:00Z",
    severity: "bad",
    reason: "messages waiting with no consumer attached",
  }),
  queue({ name: "quiet", severity: "unknown" }),
  queue({ name: "slow", backlog: 1, severity: "warn", reason: "oldest message waiting 30m" }),
]

const dataRows = () => screen.getAllByRole("row").slice(1)

describe("sortBySeverity", () => {
  it("puts problems first, then warnings, unknown, healthy, each by name", () => {
    expect(sortBySeverity(queues).map((q) => q.name)).toEqual([
      "orphan-dlq",
      "slow",
      "quiet",
      "ingest",
    ])
  })

  it("filters by substring, case-insensitively", () => {
    expect(filterByName(queues, "DLQ").map((q) => q.name)).toEqual(["orphan-dlq"])
  })
})

describe("QueuesTable", () => {
  const now = new Date("2026-09-27T12:00:00Z")

  it("shows the worst queue first with its reason, backlog and wait", () => {
    render(<QueuesTable rows={queues} now={now} />)
    const first = dataRows()[0] as HTMLElement
    expect(within(first).getByText("orphan-dlq")).toBeTruthy()
    expect(within(first).getByText("messages waiting with no consumer attached")).toBeTruthy()
    expect(within(first).getByText("14")).toBeTruthy()
    expect(within(first).getByText("30m ago")).toBeTruthy()
    // A queue with no consumer says so, rather than showing an empty cell.
    expect(within(first).getByText("none")).toBeTruthy()
  })

  it("renders missing numbers as a dash, not zero", () => {
    render(<QueuesTable rows={queues} now={now} />)
    const quiet = dataRows().find((r) => within(r).queryByText("quiet")) as HTMLElement
    expect(within(quiet).getAllByText("-").length).toBeGreaterThan(2)
  })

  it("filters by name and counts what is shown", () => {
    render(<QueuesTable rows={queues} now={now} />)
    fireEvent.change(screen.getByLabelText("Filter queues by name"), { target: { value: "in" } })
    expect(dataRows().length).toBe(1)
    expect(screen.getByText("1 of 4 queues")).toBeTruthy()
  })
})

describe("D1Table", () => {
  const dbs: ReadonlyArray<D1Row> = [
    {
      id: "a",
      name: "fine",
      readQueries: 100,
      rowsRead: 150,
      rowsPerQuery: 1.5,
      p90Ms: 0.4,
      sizeBytes: 2048,
      severity: "ok",
    },
    {
      id: "b",
      name: "scanner",
      readQueries: 96_299,
      rowsRead: 304_264_835,
      rowsPerQuery: 3159.6,
      p90Ms: 2.17,
      sizeBytes: 121_368_576,
      severity: "bad",
      reason: "3.2k rows read per query — likely a missing index",
    },
  ]

  it("ranks the scanning database first and explains why", () => {
    render(<D1Table rows={dbs} />)
    const first = dataRows()[0] as HTMLElement
    expect(within(first).getByText("scanner")).toBeTruthy()
    expect(within(first).getByText(/likely a missing index/)).toBeTruthy()
    expect(within(first).getByText("3.2k")).toBeTruthy()
    expect(within(first).getByText("116MB")).toBeTruthy()
  })
})

describe("format", () => {
  it("formats bytes in binary units like the terminal", () => {
    expect(bytes(512)).toBe("512B")
    expect(bytes(121_368_576)).toBe("116MB")
    expect(bytes(undefined)).toBe("-")
  })

  it("formats waits so a nine-minute lag reads as minutes, not 557 seconds", () => {
    expect(duration(0.7)).toBe("0.7ms")
    expect(duration(7_800)).toBe("7.8s")
    expect(duration(557_350)).toBe("9m17s")
    expect(duration(7_500_000)).toBe("2h5m")
  })
})

describe("QueuesTable consumer badge", () => {
  it("is red only when an unconsumed queue is holding messages", () => {
    render(
      <QueuesTable
        rows={[
          queue({ name: "idle-dlq", consumers: [], backlog: 0 }),
          queue({ name: "full-dlq", consumers: [], backlog: 9, severity: "bad" }),
        ]}
      />,
    )
    const badge = (name: string) =>
      within(dataRows().find((r) => within(r).queryByText(name)) as HTMLElement).getByText("none")
    expect(badge("full-dlq").outerHTML).not.toBe(badge("idle-dlq").outerHTML)
  })
})
