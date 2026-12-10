import { describe, expect, it } from "vitest"
import { normalizeOutcome, parseStackFrames, splitErrorString } from "../src/model/invocation.ts"

describe("parseStackFrames", () => {
  it("parses V8 frames with and without a function name", () => {
    const stack = [
      "TypeError: x is not a function",
      "    at handleRequest (worker.js:12:34)",
      "    at async Object.fetch (file:///src/index.ts:5:9)",
      "    at worker.js:99:1",
    ].join("\n")
    const frames = parseStackFrames(stack)
    expect(frames).toEqual([
      {
        raw: "at handleRequest (worker.js:12:34)",
        fn: "handleRequest",
        file: "worker.js",
        line: 12,
        column: 34,
        resolved: false,
      },
      {
        raw: "at async Object.fetch (file:///src/index.ts:5:9)",
        fn: "Object.fetch",
        file: "file:///src/index.ts",
        line: 5,
        column: 9,
        resolved: false,
      },
      { raw: "at worker.js:99:1", file: "worker.js", line: 99, column: 1, resolved: false },
    ])
  })

  it("keeps unparseable lines as raw frames", () => {
    const frames = parseStackFrames("Error: boom\n    at <anonymous>\n    at native")
    expect(frames.length).toBe(2)
    expect(frames[0]).toEqual({ raw: "at <anonymous>", resolved: false })
  })

  it("returns no frames for an empty stack", () => {
    expect(parseStackFrames("")).toEqual([])
    expect(parseStackFrames("Error: only a message")).toEqual([])
  })
})

describe("splitErrorString", () => {
  it("splits 'Name: message' and defaults the name", () => {
    expect(splitErrorString("TypeError: x is not a function")).toEqual({
      name: "TypeError",
      message: "x is not a function",
    })
    expect(splitErrorString("something went wrong")).toEqual({
      name: "Error",
      message: "something went wrong",
    })
    expect(splitErrorString("Error: boom\n    at f (a.js:1:1)")).toEqual({
      name: "Error",
      message: "boom",
    })
  })
})

describe("normalizeOutcome", () => {
  it("maps known outcomes and falls back to unknown", () => {
    expect(normalizeOutcome("ok")).toBe("ok")
    expect(normalizeOutcome("exceededCpu")).toBe("exceededCpu")
    expect(normalizeOutcome("weird")).toBe("unknown")
    expect(normalizeOutcome(undefined)).toBe("unknown")
  })
})
