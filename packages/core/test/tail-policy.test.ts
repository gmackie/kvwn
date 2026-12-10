import { describe, expect, it } from "vitest"
import { isFatalCreateFailure } from "../src/cloudflare/tail.ts"

describe("isFatalCreateFailure", () => {
  it("is fatal only when the tail never opened", () => {
    expect(isFatalCreateFailure({ kind: "create" }, false)).toBe(true)
    expect(isFatalCreateFailure({ kind: "create" }, true)).toBe(false)
    expect(isFatalCreateFailure({ kind: "socket" }, false)).toBe(false)
  })
})
