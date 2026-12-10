import { describe, expect, it } from "vitest"
import { ago, bytes, clip, count, duration, percent } from "../src/format.ts"

describe("count", () => {
  it("leaves small numbers alone and scales larger ones", () => {
    expect(count(0)).toBe("0")
    expect(count(938)).toBe("938")
    expect(count(12_400)).toBe("12k")
    expect(count(1_620_000_000)).toBe("1.6B")
    expect(count(4_317_585)).toBe("4.3M")
  })
  it("keeps one decimal only below ten, so the column width stays stable", () => {
    expect(count(9_400)).toBe("9.4k")
    expect(count(48_100)).toBe("48k")
  })
  it("renders an absent value as a dash, never as zero", () => {
    expect(count(undefined)).toBe("-")
  })
})

describe("bytes", () => {
  it("scales in binary units", () => {
    expect(bytes(512)).toBe("512B")
    expect(bytes(12_288)).toBe("12KB")
    expect(bytes(121_368_576)).toBe("116MB")
    expect(bytes(2_050_613_200)).toBe("1.9GB")
  })
  it("distinguishes absent from zero", () => {
    expect(bytes(undefined)).toBe("-")
    expect(bytes(0)).toBe("0B")
  })
})

describe("duration", () => {
  it("keeps two decimals below a millisecond, where D1 latencies live", () => {
    expect(duration(0.7)).toBe("0.7ms")
    expect(duration(0.36)).toBe("0.36ms")
  })
  it("drops to one decimal above a millisecond, so the column stays narrow", () => {
    expect(duration(2.68)).toBe("2.7ms")
    expect(duration(9)).toBe("9ms")
  })
  it("switches units as the value grows", () => {
    expect(duration(184)).toBe("184ms")
    expect(duration(7_800)).toBe("7.8s")
    expect(duration(45_000)).toBe("45s")
    expect(duration(557_350)).toBe("9m17s")
    expect(duration(7_200_000)).toBe("2h")
  })
  it("renders an absent value as a dash", () => {
    expect(duration(undefined)).toBe("-")
  })
})

describe("percent", () => {
  it("formats rates", () => {
    expect(percent(0)).toBe("0%")
    expect(percent(0.026)).toBe("2.6%")
    expect(percent(0.5)).toBe("50%")
  })
  it("never rounds a real failure rate down to zero", () => {
    expect(percent(0.0004)).toBe("<0.1%")
  })
})

describe("ago and clip", () => {
  it("measures back from now", () => {
    expect(ago(1_000_000, 1_004_000)).toBe("4.0s")
    expect(ago(undefined, 1)).toBe("-")
  })
  it("marks a clipped name so it cannot be mistaken for a real one", () => {
    expect(clip("short", 10)).toBe("short")
    expect(clip("a-very-long-worker-name", 10)).toBe("a-very-lo…")
  })
})
