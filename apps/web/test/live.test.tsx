// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { useLiveTail } from "../src/lib/live.ts"
import { invocation } from "./fixtures.ts"

class FakeEventSource {
  static instances: Array<FakeEventSource> = []
  url: string
  onmessage: ((e: MessageEvent) => void) | null = null
  onerror: ((e: Event) => void) | null = null
  onopen: ((e: Event) => void) | null = null
  closed = false
  listeners: Record<string, Array<(e: Event) => void>> = {}
  addEventListener(type: string, fn: (e: Event) => void) {
    const list = this.listeners[type] ?? []
    list.push(fn)
    this.listeners[type] = list
  }
  constructor(url: string) {
    this.url = url
    FakeEventSource.instances.push(this)
  }
  emit(data: unknown) {
    this.onmessage?.(new MessageEvent("message", { data: JSON.stringify(data) }))
  }
  close() {
    this.closed = true
  }
}

describe("useLiveTail", () => {
  beforeEach(() => {
    FakeEventSource.instances = []
    vi.stubGlobal("EventSource", FakeEventSource)
  })
  afterEach(() => vi.unstubAllGlobals())

  it("does nothing while disabled and connects to the worker's tail when enabled", () => {
    const { result, rerender } = renderHook(({ enabled }) => useLiveTail("demo-shop", enabled), {
      initialProps: { enabled: false },
    })
    expect(FakeEventSource.instances).toHaveLength(0)
    expect(result.current.status).toBe("idle")
    rerender({ enabled: true })
    expect(FakeEventSource.instances[0]?.url).toBe("/api/workers/demo-shop/tail")
    expect(result.current.status).toBe("connecting")
  })

  it("collects invocations newest-first in a bounded ring buffer and records markers", () => {
    const { result } = renderHook(() => useLiveTail("demo-shop", true, { limit: 2 }))
    const es = FakeEventSource.instances[0]!
    act(() => es.onopen?.(new Event("open")))
    expect(result.current.status).toBe("open")
    act(() => {
      es.emit({ _tag: "invocation", invocation: invocation({ requestId: "a" }) })
      es.emit({ _tag: "invocation", invocation: invocation({ requestId: "b" }) })
      es.emit({ _tag: "reconnected", at: "2026-09-09T11:00:00.000Z", attempt: 1 })
      es.emit({ _tag: "invocation", invocation: invocation({ requestId: "c" }) })
    })
    expect(result.current.invocations.map((i) => i.requestId)).toEqual(["c", "b"])
    expect(result.current.markers).toHaveLength(1)
    expect(result.current.markers[0]?.attempt).toBe(1)
  })

  it("closes the source when disabled or unmounted", () => {
    const { rerender, unmount } = renderHook(({ enabled }) => useLiveTail("demo-shop", enabled), {
      initialProps: { enabled: true },
    })
    const es = FakeEventSource.instances[0]!
    rerender({ enabled: false })
    expect(es.closed).toBe(true)
    rerender({ enabled: true })
    const es2 = FakeEventSource.instances[1]!
    unmount()
    expect(es2.closed).toBe(true)
  })

  it("closes the source and reports failure on a server error event (no browser retry loop)", () => {
    const { result } = renderHook(() => useLiveTail("demo-shop", true))
    const es = FakeEventSource.instances[0]!
    act(() => {
      for (const fn of es.listeners.error ?? [])
        fn(new MessageEvent("error", { data: JSON.stringify({ message: "no scope" }) }))
    })
    expect(es.closed).toBe(true)
    expect(result.current.status).toBe("failed")
    expect(result.current.error).toBe("no scope")
  })

  it("ignores malformed frames", () => {
    const { result } = renderHook(() => useLiveTail("demo-shop", true))
    const es = FakeEventSource.instances[0]!
    act(() => es.onmessage?.(new MessageEvent("message", { data: "not json" })))
    expect(result.current.invocations).toEqual([])
  })
})
