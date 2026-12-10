import { describe, expect, it } from "vitest"
import { actionFor, cyclePane, type KeyLike, moveCursor } from "../src/keys.ts"

/** OpenTUI names printable keys by their character and special keys by word. */
const key = (name: string, over: Partial<KeyLike> = {}): KeyLike => ({
  name,
  sequence: name.length === 1 ? name : undefined,
  ...over,
})

const ctx = { filtering: false, pageSize: 10 }
const typing = { filtering: true, pageSize: 10 }

describe("actionFor, browsing", () => {
  it("switches panes by letter and by tab", () => {
    expect(actionFor(key("q"), ctx)).toEqual({ kind: "pane", pane: "queues" })
    expect(actionFor(key("d"), ctx)).toEqual({ kind: "pane", pane: "d1" })
    expect(actionFor(key("tab"), ctx)).toEqual({ kind: "cyclePane", direction: 1 })
    expect(actionFor(key("tab", { shift: true }), ctx)).toEqual({
      kind: "cyclePane",
      direction: -1,
    })
  })

  it("moves by arrows and by vi keys, and pages by the caller's page size", () => {
    expect(actionFor(key("down"), ctx)).toEqual({ kind: "move", delta: 1 })
    expect(actionFor(key("k"), ctx)).toEqual({ kind: "move", delta: -1 })
    expect(actionFor(key("pagedown"), ctx)).toEqual({ kind: "move", delta: 10 })
  })

  it("maps the remaining commands", () => {
    expect(actionFor(key("/"), ctx)).toEqual({ kind: "startFilter" })
    expect(actionFor(key("r"), ctx)).toEqual({ kind: "refresh" })
    expect(actionFor(key("t"), ctx)).toEqual({ kind: "tail" })
    expect(actionFor(key("?"), ctx)).toEqual({ kind: "help" })
    expect(actionFor(key("return"), ctx)).toEqual({ kind: "select" })
    expect(actionFor(key("escape"), ctx)).toEqual({ kind: "back" })
  })

  it("quits on ctrl-c from anywhere, including mid-filter", () => {
    expect(actionFor(key("c", { ctrl: true }), ctx)).toEqual({ kind: "quit" })
    expect(actionFor(key("c", { ctrl: true }), typing)).toEqual({ kind: "quit" })
  })

  it("ignores keys it has no meaning for, and letters with control held", () => {
    expect(actionFor(key("z"), ctx)).toBeUndefined()
    expect(actionFor(key("q", { ctrl: true }), ctx)).toBeUndefined()
  })
})

describe("actionFor, filtering", () => {
  it("treats printable keys as text rather than as commands", () => {
    expect(actionFor(key("q"), typing)).toEqual({ kind: "filterInput", text: "q" })
    expect(actionFor(key("/"), typing)).toEqual({ kind: "filterInput", text: "/" })
  })

  it("types the shifted character, not the key name", () => {
    expect(actionFor({ name: "a", shift: true, sequence: "A" }, typing)).toEqual({
      kind: "filterInput",
      text: "A",
    })
  })

  it("keeps enter and escape as the two ways out", () => {
    expect(actionFor(key("return"), typing)).toEqual({ kind: "endFilter", keep: true })
    expect(actionFor(key("escape"), typing)).toEqual({ kind: "endFilter", keep: false })
  })

  it("still moves the selection while the filter is open", () => {
    expect(actionFor(key("down"), typing)).toEqual({ kind: "move", delta: 1 })
  })

  it("deletes with backspace and with delete", () => {
    expect(actionFor(key("backspace"), typing)).toEqual({ kind: "filterBackspace" })
    expect(actionFor(key("delete"), typing)).toEqual({ kind: "filterBackspace" })
  })

  it("never types a control key's name into the filter", () => {
    expect(actionFor(key("tab"), typing)).toBeUndefined()
    expect(actionFor(key("pageup"), typing)).toBeUndefined()
  })
})

describe("cyclePane", () => {
  it("wraps in both directions", () => {
    expect(cyclePane("workers", 1)).toBe("queues")
    expect(cyclePane("d1", 1)).toBe("workers")
    expect(cyclePane("workers", -1)).toBe("d1")
  })
})

describe("moveCursor", () => {
  it("clamps rather than wrapping, so a long list does not lose your place", () => {
    expect(moveCursor(0, -1, 10)).toBe(0)
    expect(moveCursor(9, 1, 10)).toBe(9)
    expect(moveCursor(5, 10, 10)).toBe(9)
    expect(moveCursor(5, -10, 10)).toBe(0)
  })

  it("stays at zero when there is nothing to select", () => {
    expect(moveCursor(0, 1, 0)).toBe(0)
  })
})
