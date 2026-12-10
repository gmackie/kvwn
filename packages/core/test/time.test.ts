import { describe, expect, it } from "vitest"
import { DEFAULT_WINDOW_MS, parseDuration, parseSince } from "../src/time.ts"

const now = Date.parse("2026-09-09T12:00:00Z")

describe("parseDuration", () => {
  it("parses seconds, minutes, hours, days", () => {
    expect(parseDuration("30s")).toBe(30_000)
    expect(parseDuration("15m")).toBe(15 * 60_000)
    expect(parseDuration("2h")).toBe(2 * 3_600_000)
    expect(parseDuration("1d")).toBe(86_400_000)
  })

  it("tolerates whitespace and upper case", () => {
    expect(parseDuration(" 5M ")).toBe(5 * 60_000)
  })

  it("rejects garbage with InvalidDuration", () => {
    for (const bad of ["", "abc", "15", "1w", "-5m", "1.5h"]) {
      expect(() => parseDuration(bad)).toThrow(/InvalidDuration|duration/)
    }
  })
})

describe("parseSince", () => {
  it("defaults to the last hour", () => {
    expect(parseSince(undefined, now)).toEqual({ from: now - DEFAULT_WINDOW_MS, to: now })
    expect(DEFAULT_WINDOW_MS).toBe(3_600_000)
  })

  it("treats a duration as relative to now", () => {
    expect(parseSince("15m", now)).toEqual({ from: now - 15 * 60_000, to: now })
  })

  it("accepts an ISO timestamp", () => {
    expect(parseSince("2026-09-09T11:00:00Z", now)).toEqual({
      from: Date.parse("2026-09-09T11:00:00Z"),
      to: now,
    })
  })

  it("accepts an explicit until as duration or ISO", () => {
    expect(parseSince("2h", now, "30m")).toEqual({
      from: now - 2 * 3_600_000,
      to: now - 30 * 60_000,
    })
    expect(parseSince("2h", now, "2026-09-09T11:30:00Z")).toEqual({
      from: now - 2 * 3_600_000,
      to: Date.parse("2026-09-09T11:30:00Z"),
    })
  })

  it("rejects invalid input and inverted windows", () => {
    expect(() => parseSince("nope", now)).toThrow(/InvalidDuration|duration/)
    expect(() => parseSince("5m", now, "10m")).toThrow(/InvalidDuration|before/)
  })
})
