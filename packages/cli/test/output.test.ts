import { describe, expect, it } from "vitest"
import { renderWorkersTable } from "../src/commands/workers.ts"
import { relativeTime, renderTable, truncate } from "../src/output.ts"

describe("renderTable", () => {
  it("pads columns and renders missing cells as dashes", () => {
    const out = renderTable(
      ["A", "BB"],
      [
        ["x", 1],
        [undefined, "yy"],
      ],
    )
    expect(out).toBe("A  BB\nx  1\n-  yy")
  })
})

describe("relativeTime", () => {
  const now = new Date("2026-09-09T12:00:00Z")
  it("formats seconds, minutes, hours, days", () => {
    expect(relativeTime("2026-09-09T11:59:30Z", now)).toBe("30s ago")
    expect(relativeTime("2026-09-09T11:30:00Z", now)).toBe("30m ago")
    expect(relativeTime("2026-09-08T12:00:00Z", now)).toBe("24h ago")
    expect(relativeTime("2026-09-01T12:00:00Z", now)).toBe("8d ago")
    expect(relativeTime(undefined, now)).toBe("-")
  })
})

describe("truncate", () => {
  it("shortens long strings with an ellipsis", () => {
    expect(truncate("abcdefghij", 6)).toBe("abcde…")
    expect(truncate("abc", 6)).toBe("abc")
  })
})

describe("renderWorkersTable", () => {
  it("caps the handlers column so wide rows do not blow out the table", () => {
    const out = renderWorkersTable(
      [
        {
          name: "w",
          createdOn: "2026-09-09T11:00:00Z",
          modifiedOn: "2026-09-09T11:00:00Z",
          compatibilityDate: "2026-01-01",
          compatibilityFlags: [],
          handlers: Array.from({ length: 40 }, (_, i) => `handler${i}`),
          hasAssets: false,
          lastDeployedFrom: "wrangler",
          logpush: false,
          tailConsumers: [],
        },
      ],
      new Date("2026-09-09T12:00:00Z"),
    )
    const header = out.split("\n")[0]!
    expect(header.length).toBeLessThan(120)
    expect(out).toContain("…")
  })
})

describe("renderWorkersTable p99", () => {
  it("shows a P99 column when fleet stats carry p99Ms", async () => {
    const { renderWorkersTable } = await import("../src/commands/workers.ts")
    const out = renderWorkersTable(
      [
        {
          name: "w",
          createdOn: "2026-09-09T11:00:00Z",
          modifiedOn: "2026-09-09T11:00:00Z",
          compatibilityDate: "2026-01-01",
          compatibilityFlags: [],
          handlers: ["fetch"],
          hasAssets: false,
          lastDeployedFrom: "wrangler",
          logpush: false,
          tailConsumers: [],
        },
      ],
      new Date("2026-09-09T12:00:00Z"),
      new Map([["w", { requests: 100, errors: 5, p99Ms: 812 }]]),
    )
    expect(out.split("\n")[0]).toContain("P99")
    expect(out).toContain("812ms")
  })
})
