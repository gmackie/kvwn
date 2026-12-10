/**
 * Filter shapes verified against the live Workers Logs API on 2026-09-10 (see
 * docs/dev/notes.md). Each case here failed with HTTP 400 before the fix.
 */
import { describe, expect, it } from "vitest"
import { eventFilters, requestIdFilter } from "../src/cloudflare/telemetry.ts"

describe("filter groups carry the kind discriminator", () => {
  it("marks a nested OR group as kind=group and its children as kind=filter", () => {
    const filters = eventFilters({ worker: "demo-shop", from: 1, to: 2, status: "error" })
    const group = filters.find((f) => "filters" in f)
    expect(group, "status=error needs an OR group").toBeDefined()
    // Cloudflare rejects a group without `kind` with HTTP 400.
    expect(group).toMatchObject({ kind: "group", filterCombination: "or" })
    for (const child of (group as unknown as { filters: ReadonlyArray<Record<string, unknown>> })
      .filters) {
      expect(child.kind).toBe("filter")
    }
  })

  it("marks plain filters as kind=filter too", () => {
    const filters = eventFilters({ worker: "demo-shop", from: 1, to: 2 })
    expect(filters[0]).toMatchObject({ kind: "filter", key: "$metadata.service" })
  })
})

describe("requestIdFilter", () => {
  it("expands ids into an OR group of eq, because `in` with an array is rejected", () => {
    const f = requestIdFilter(["a", "b", "c"])
    expect(f).toMatchObject({ kind: "group", filterCombination: "or" })
    expect(f.filters).toHaveLength(3)
    expect(f.filters[0]).toEqual({
      kind: "filter",
      key: "$metadata.requestId",
      operation: "eq",
      type: "string",
      value: "a",
    })
    expect(JSON.stringify(f)).not.toContain('"in"')
  })

  it("still produces a group for a single id, so callers have one shape", () => {
    expect(requestIdFilter(["only"]).filters).toHaveLength(1)
  })
})
