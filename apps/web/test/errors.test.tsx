// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { ErrorGroups } from "../src/components/ErrorGroups.tsx"
import { TelemetryErrorState } from "../src/components/TelemetryErrorState.tsx"
import { ApiError } from "../src/lib/api.ts"
import { group } from "./fixtures.ts"

afterEach(cleanup)

const now = new Date("2026-09-09T11:30:00Z")

describe("ErrorGroups", () => {
  it("renders a card per group with count, times, top frame and a sample that opens", () => {
    const onSelect = vi.fn()
    render(<ErrorGroups groups={[group]} onSelect={onSelect} now={now} />)
    // title is the first line of the message
    expect(screen.getByRole("heading", { name: "TypeError: x is not a function" })).toBeTruthy()
    expect(screen.getByText("7")).toBeTruthy()
    expect(screen.getByText(/first seen/i).textContent).toContain("50m ago")
    expect(screen.getByText(/last seen/i).textContent).toContain("30m ago")
    expect(screen.queryByText(/approx/i)).toBeNull()
    expect(screen.getByText(/src\/handler\.ts:42/)).toBeTruthy()
    const sample = screen.getByRole("button", { name: /sample/i })
    expect(sample.textContent).toContain("POST")
    expect(sample.textContent).toContain("/api/checkout")
    fireEvent.click(sample)
    expect(onSelect).toHaveBeenCalledWith(group.sample)
  })

  it("marks approximate times and renders an empty state", () => {
    render(<ErrorGroups groups={[{ ...group, timesKnown: false }]} onSelect={() => {}} now={now} />)
    expect(screen.getAllByText(/approx/i).length).toBeGreaterThan(0)
    cleanup()
    render(<ErrorGroups groups={[]} onSelect={() => {}} now={now} />)
    expect(screen.getByText(/no errors/i)).toBeTruthy()
  })
})

describe("TelemetryErrorState", () => {
  it("renders the wrangler hint for a 409", () => {
    const err = new ApiError(
      409,
      {
        _tag: "ObservabilityDisabledError",
        worker: "demo-shop",
        hint: "Add `[observability]\nenabled = true` to wrangler.toml and redeploy.",
      },
      "Observability is disabled for demo-shop",
    )
    render(<TelemetryErrorState worker="demo-shop" error={err} />)
    expect(screen.getByText(/observability is (disabled|off)/i)).toBeTruthy()
    expect(screen.getAllByText(/enabled = true/).length).toBeGreaterThan(0)
  })

  it("renders the token instructions for a 502 with authRequired", () => {
    const err = new ApiError(
      502,
      {
        _tag: "UpstreamError",
        status: 403,
        message: "Authentication error",
        endpoint: "/telemetry/query",
        authRequired: true,
      },
      "Cloudflare API: Authentication error",
    )
    render(<TelemetryErrorState worker="demo-shop" error={err} />)
    expect(screen.getAllByText(/Workers Observability: Read/).length).toBeGreaterThan(0)
    expect(screen.getByText(/CLOUDFLARE_API_TOKEN/)).toBeTruthy()
  })

  it("falls back to a generic error with retry", () => {
    const onRetry = vi.fn()
    render(<TelemetryErrorState worker="demo-shop" error={new Error("boom")} onRetry={onRetry} />)
    expect(screen.getByText("boom")).toBeTruthy()
    fireEvent.click(screen.getByRole("button", { name: /retry/i }))
    expect(onRetry).toHaveBeenCalled()
  })
})
