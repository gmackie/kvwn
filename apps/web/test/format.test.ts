import { describe, expect, it } from "vitest"
import { compact, percent, relativeTime, shortId } from "../src/lib/format.ts"

const now = new Date("2026-09-09T12:00:00Z")

describe("relativeTime", () => {
  it("renders human deltas and a dash for missing input", () => {
    expect(relativeTime(undefined, now)).toBe("-")
    expect(relativeTime("2026-09-09T11:59:30Z", now)).toBe("30s ago")
    expect(relativeTime("2026-09-09T11:15:00Z", now)).toBe("45m ago")
    expect(relativeTime("2026-09-08T20:00:00Z", now)).toBe("16h ago")
    expect(relativeTime("2026-09-01T12:00:00Z", now)).toBe("8d ago")
    expect(relativeTime("not a date", now)).toBe("not a date")
  })
})

describe("percent", () => {
  it("formats a ratio with one decimal and dashes undefined", () => {
    expect(percent(0.2)).toBe("20.0%")
    expect(percent(0.00123)).toBe("0.1%")
    expect(percent(0)).toBe("0.0%")
    expect(percent(undefined)).toBe("-")
  })
})

describe("compact", () => {
  it("abbreviates large counts", () => {
    expect(compact(undefined)).toBe("-")
    expect(compact(950)).toBe("950")
    expect(compact(12_345)).toBe("12.3k")
    expect(compact(3_400_000)).toBe("3.4M")
  })
})

describe("shortId", () => {
  it("keeps the first 8 chars of a version id", () => {
    expect(shortId("0a1b2c3d-4e5f-6789-abcd-ef0123456789")).toBe("0a1b2c3d")
    expect(shortId(undefined)).toBe("-")
  })
})
