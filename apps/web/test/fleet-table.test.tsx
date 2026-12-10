// @vitest-environment jsdom
import type { WorkerRow } from "@kvwn/core/api/schema"
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react"
import { MemoryRouter } from "react-router"
import { afterEach, describe, expect, it } from "vitest"
import { FleetTable } from "../src/components/FleetTable.tsx"
import { filterFleet, sortFleet } from "../src/lib/fleet.ts"

const row = (over: Partial<WorkerRow> & { name: string }): WorkerRow => ({
  modifiedOn: "2026-09-01T00:00:00Z",
  handlers: ["fetch"],
  hasAssets: false,
  ...over,
})

const rows: ReadonlyArray<WorkerRow> = [
  row({
    name: "demo-shop",
    modifiedOn: "2026-09-08T00:00:00Z",
    requests1h: 1000,
    errors1h: 10,
    errorRate: 0.01,
  }),
  row({
    name: "example-store-web",
    modifiedOn: "2026-09-02T00:00:00Z",
    requests1h: 500,
    errors1h: 100,
    errorRate: 0.2,
    hasAssets: true,
  }),
  row({ name: "zeta-cron", modifiedOn: "2026-09-09T00:00:00Z", handlers: ["scheduled"] }),
  row({ name: "alpha-old", modifiedOn: "2026-01-01T00:00:00Z" }),
]

const now = new Date("2026-09-09T12:00:00Z")

const renderTable = (data: ReadonlyArray<WorkerRow> = rows) =>
  render(
    <MemoryRouter>
      <FleetTable rows={data} now={now} />
    </MemoryRouter>,
  )

const names = () =>
  screen
    .getAllByRole("row")
    .slice(1)
    .map((r) => within(r).getAllByRole("cell")[0]!.textContent?.trim())

afterEach(cleanup)

describe("sortFleet", () => {
  it("orders by error rate desc, then most recently modified", () => {
    expect(sortFleet(rows).map((r) => r.name)).toEqual([
      "example-store-web",
      "demo-shop",
      "zeta-cron",
      "alpha-old",
    ])
  })
})

describe("filterFleet", () => {
  it("matches case-insensitively on name", () => {
    expect(filterFleet(rows, "STORE").map((r) => r.name)).toEqual(["example-store-web"])
    expect(filterFleet(rows, "  ").length).toBe(rows.length)
  })
})

describe("FleetTable", () => {
  it("renders one linked row per worker in severity order", () => {
    renderTable()
    expect(names()).toEqual(["example-store-web", "demo-shop", "zeta-cron", "alpha-old"])
    const link = screen.getByRole("link", { name: "example-store-web" })
    expect(link.getAttribute("href")).toBe("/workers/example-store-web")
  })

  it("shows metrics, dashes for missing metrics, and a severity badge", () => {
    renderTable()
    const bad = screen.getByRole("link", { name: "example-store-web" }).closest("tr")!
    expect(bad.textContent).toContain("20.0%")
    expect(bad.textContent).toContain("500")
    expect(bad.textContent).toContain("assets")
    const quiet = screen.getByRole("link", { name: "zeta-cron" }).closest("tr")!
    const cells = within(quiet)
      .getAllByRole("cell")
      .map((c) => c.textContent?.trim())
    expect(cells[1]).toBe("-")
    expect(cells[2]).toBe("-")
    expect(cells[3]).toBe("-")
    expect(quiet.textContent).toContain("scheduled")
    expect(quiet.textContent).toContain("12h ago")
  })

  it("filters rows by the search box", () => {
    renderTable()
    fireEvent.change(screen.getByPlaceholderText(/filter/i), { target: { value: "shop" } })
    expect(names()).toEqual(["demo-shop"])
    fireEvent.change(screen.getByPlaceholderText(/filter/i), { target: { value: "nothing" } })
    expect(screen.queryAllByRole("row").length).toBe(0)
    expect(screen.getByText(/no workers match/i)).toBeTruthy()
  })
})
