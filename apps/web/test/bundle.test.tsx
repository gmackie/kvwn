// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { BundleDialog } from "../src/components/BundleDialog.tsx"
import { DEFAULT_FILTERS } from "../src/lib/filters.ts"

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const result = {
  dir: "/home/demo/.kvwn/bundles/demo-shop-2026-09-09",
  readmePath: "/home/demo/.kvwn/bundles/demo-shop-2026-09-09/README.md",
  stats: { invocations: 12, errorGroups: 2, resolvedFrames: 3, unresolvedFrames: 1, snippets: 2 },
  checks: ["A deploy landed inside the window.", "8 of 10 failures hit /api/checkout."],
}

const renderDialog = (onOpenChange = vi.fn()) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <BundleDialog
        worker="demo-shop"
        open
        onOpenChange={onOpenChange}
        filters={{ ...DEFAULT_FILTERS, range: "6h", status: "error", path: "/api/checkout" }}
        preview={{ invocations: 10, errorGroups: 2 }}
      />
    </QueryClientProvider>,
  )

describe("BundleDialog", () => {
  it("previews the current window, posts the filters, and shows the result", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify(result), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    )
    vi.stubGlobal("fetch", fetchMock)
    renderDialog()
    expect(screen.getByText(/~10 invocations, 2 error groups/)).toBeTruthy()
    fireEvent.click(screen.getByRole("button", { name: /^create/i }))
    await waitFor(() => expect(screen.getByText(result.dir)).toBeTruthy())
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe("/api/workers/demo-shop/bundle")
    expect(init.method).toBe("POST")
    expect(JSON.parse(String(init.body))).toEqual({
      since: "6h",
      status: "error",
      path: "/api/checkout",
      limit: 200,
      top: 10,
    })
    expect(screen.getByText(/A deploy landed inside the window/)).toBeTruthy()
    expect(
      screen.getByText(
        `Read the bundle at ${result.dir}/README.md and diagnose the failing route.`,
      ),
    ).toBeTruthy()
  })

  it("shows the server error when the bundle fails", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({ _tag: "UpstreamError", status: 500, message: "nope", endpoint: "/x" }),
            { status: 502, headers: { "content-type": "application/json" } },
          ),
      ),
    )
    renderDialog()
    fireEvent.click(screen.getByRole("button", { name: /^create/i }))
    await waitFor(() => expect(screen.getByText(/Cloudflare API: nope/)).toBeTruthy())
  })
})
