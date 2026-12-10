// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react"
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { InvocationDetail } from "../src/components/InvocationDetail.tsx"
import { InvocationFilterBar } from "../src/components/InvocationFilterBar.tsx"
import { InvocationList } from "../src/components/InvocationList.tsx"
import { DEFAULT_FILTERS, filtersToQuery } from "../src/lib/filters.ts"
import { failing, invocation, ok } from "./fixtures.ts"

beforeAll(() => {
  // jsdom has no layout; the virtualizer reads clientWidth/clientHeight of the scroll element,
  // so give it a viewport or no rows would be materialised.
  Object.defineProperty(HTMLElement.prototype, "clientHeight", {
    configurable: true,
    get: () => 600,
  })
  Object.defineProperty(HTMLElement.prototype, "clientWidth", {
    configurable: true,
    get: () => 800,
  })
})

afterEach(cleanup)

describe("InvocationList", () => {
  it("renders one row per invocation with outcome, status, route, timing and counts", () => {
    const onSelect = vi.fn()
    render(
      <InvocationList
        invocations={[failing, ok]}
        hasMore={false}
        loadingMore={false}
        onLoadMore={() => {}}
        onSelect={onSelect}
      />,
    )
    const rows = screen.getAllByRole("button", { name: /^invocation /i })
    expect(rows.length).toBe(2)
    const boom = rows[0]!
    expect(boom.textContent).toContain("exception")
    expect(boom.textContent).toContain("500")
    expect(boom.textContent).toContain("POST")
    expect(boom.textContent).toContain("/api/checkout")
    expect(boom.textContent).toContain("250ms")
    expect(boom.textContent).toContain("2 logs")
    expect(boom.textContent).toContain("1 exception")
    fireEvent.click(boom)
    expect(onSelect).toHaveBeenCalledWith(failing)
  })

  it("shows warnings, an enabled Live toggle, and Load more when a cursor exists", () => {
    const onLoadMore = vi.fn()
    render(
      <InvocationList
        invocations={[ok]}
        warnings={["hydration query failed"]}
        hasMore
        loadingMore={false}
        onLoadMore={onLoadMore}
        onSelect={() => {}}
      />,
    )
    expect(screen.getByText(/hydration query failed/)).toBeTruthy()
    const live = screen.getByRole("switch", { name: /live/i })
    expect(live.hasAttribute("disabled") || live.getAttribute("aria-disabled") === "true").toBe(
      false,
    )
    fireEvent.click(screen.getByRole("button", { name: /load more/i }))
    expect(onLoadMore).toHaveBeenCalledTimes(1)
  })

  it("renders an empty state when nothing matched", () => {
    render(
      <InvocationList
        invocations={[]}
        hasMore={false}
        loadingMore={false}
        onLoadMore={() => {}}
        onSelect={() => {}}
      />,
    )
    expect(screen.getByText(/no invocations/i)).toBeTruthy()
  })
})

describe("InvocationFilterBar", () => {
  it("commits text filters on Enter and maps them to query params", () => {
    const onChange = vi.fn()
    render(<InvocationFilterBar filters={DEFAULT_FILTERS} onChange={onChange} />)
    const path = screen.getByPlaceholderText(/path/i)
    fireEvent.change(path, { target: { value: "/api/*" } })
    fireEvent.keyDown(path, { key: "Enter" })
    expect(onChange).toHaveBeenCalledWith({ ...DEFAULT_FILTERS, path: "/api/*" })
    const next = onChange.mock.calls[0]![0]
    expect(filtersToQuery(next)).toMatchObject({ since: "1h", path: "/api/*" })
  })

  it("shows the active range and status in the selects", () => {
    render(
      <InvocationFilterBar
        filters={{ ...DEFAULT_FILTERS, range: "6h", status: "5xx" }}
        onChange={() => {}}
      />,
    )
    expect(screen.getByRole("combobox", { name: /time range/i }).textContent).toContain("6h")
    expect(screen.getByRole("combobox", { name: /status/i }).textContent).toContain("5xx")
    // status select → query mapping
    expect(filtersToQuery({ ...DEFAULT_FILTERS, status: "5xx" }).status).toBe("5xx")
    expect(filtersToQuery({ ...DEFAULT_FILTERS, status: "error" }).status).toBe("error")
    expect(filtersToQuery({ ...DEFAULT_FILTERS, status: "any" }).status).toBeUndefined()
  })

  it("exposes ISO inputs for a custom range", () => {
    const onChange = vi.fn()
    render(
      <InvocationFilterBar
        filters={{ ...DEFAULT_FILTERS, range: "custom", since: "2026-09-09T10:00:00Z" }}
        onChange={onChange}
      />,
    )
    const until = screen.getByPlaceholderText(/until/i)
    fireEvent.change(until, { target: { value: "2026-09-09T11:00:00Z" } })
    fireEvent.blur(until)
    expect(onChange).toHaveBeenCalledWith({
      ...DEFAULT_FILTERS,
      range: "custom",
      since: "2026-09-09T10:00:00Z",
      until: "2026-09-09T11:00:00Z",
    })
  })
})

describe("InvocationDetail", () => {
  it("renders metadata, timing, logs, exceptions with resolved frames, and the CLI filter", () => {
    render(<InvocationDetail worker="demo-shop" invocation={failing} />)
    expect(screen.getByText("req-boom")).toBeTruthy()
    expect(screen.getByText("LHR")).toBeTruthy()
    expect(screen.getByText(/version 01234567/)).toBeTruthy()
    // timing bar: wall and cpu labelled
    expect(screen.getByLabelText(/^wall/i).textContent).toContain("250ms")
    expect(screen.getByLabelText(/^cpu/i).textContent).toContain("40ms")
    // logs in order with level badges and formatted args
    const logs = screen.getAllByRole("listitem", { name: /log line/i })
    expect(logs.length).toBe(2)
    expect(logs[0]!.textContent).toContain("info")
    expect(logs[0]!.textContent).toContain('charging {"amount":42}')
    expect(logs[1]!.textContent).toContain("warn")
    // exception
    expect(screen.getByText(/TypeError/).textContent).toContain("x is not a function")
    const frames = screen.getAllByRole("listitem", { name: /frame/i })
    expect(frames.length).toBe(2)
    expect(frames[0]!.textContent).toContain("src/handler.ts:42")
    expect(within(frames[0]!).getByText(/x\(\)/)).toBeTruthy()
    expect(frames[1]!.textContent).toContain("at anonymous")
    // CLI filter
    const cli = screen.getByText(/kvwn logs demo-shop --since/)
    expect(cli.textContent).toContain("--request-id req-boom")
  })

  it("shows an empty hint for invocations without logs or exceptions", () => {
    render(
      <InvocationDetail
        worker="demo-shop"
        invocation={invocation({
          requestId: "quiet",
          durationMs: undefined,
          wallTimeMs: undefined,
        })}
      />,
    )
    expect(screen.getByText(/no log lines/i)).toBeTruthy()
    expect(screen.queryByText(/exceptions/i)).toBeNull()
  })
})

describe("InvocationList live toggle", () => {
  // Kumo's Switch (base-ui) does not react to synthetic clicks in jsdom, so the callback wiring is
  // covered by the route-level state; here we assert the rendered state and status text.
  it("renders the Live switch enabled and unchecked by default", () => {
    render(
      <InvocationList
        invocations={[]}
        hasMore={false}
        loadingMore={false}
        onLoadMore={() => {}}
        onSelect={() => {}}
        live={false}
        onLiveChange={() => {}}
        liveStatus="idle"
      />,
    )
    const toggle = screen.getByRole("switch", { name: /live/i })
    expect(toggle.hasAttribute("disabled")).toBe(false)
    expect(toggle.getAttribute("aria-checked")).toBe("false")
  })

  it("shows checked state and the streaming status text when live", () => {
    render(
      <InvocationList
        invocations={[]}
        hasMore={false}
        loadingMore={false}
        onLoadMore={() => {}}
        onSelect={() => {}}
        live
        onLiveChange={() => {}}
        liveStatus="open"
      />,
    )
    expect(screen.getByRole("switch", { name: /live/i }).getAttribute("aria-checked")).toBe("true")
    expect(screen.getByText("streaming")).toBeTruthy()
  })
})
