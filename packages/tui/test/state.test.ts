import { describe, expect, it } from "vitest"
import { type AppState, initialState } from "../src/app.tsx"
import type { Action } from "../src/keys.ts"
import { type ReduceContext, reduce } from "../src/state.ts"

const row = { key: "k", name: "row", cells: [], severity: "ok" as const }
/** A row is under the cursor, so select has something to open. */
const ctx: ReduceContext = { length: 10, pageSize: 5, selected: row }
const at = (over: Partial<AppState> = {}): AppState => ({ ...initialState, ...over })
const run = (state: AppState, action: Action, c: ReduceContext = ctx) => reduce(state, action, c)

describe("navigation", () => {
  it("moves the cursor and clamps at both ends", () => {
    expect(run(at({ cursor: 3 }), { kind: "move", delta: 1 }).state.cursor).toBe(4)
    expect(run(at({ cursor: 0 }), { kind: "move", delta: -1 }).state.cursor).toBe(0)
    expect(run(at({ cursor: 9 }), { kind: "move", delta: 1 }).state.cursor).toBe(9)
  })

  it("jumps to top and bottom of the focused pane", () => {
    expect(run(at({ cursor: 5 }), { kind: "jump", to: "top" }).state.cursor).toBe(0)
    expect(run(at({ cursor: 0 }), { kind: "jump", to: "bottom" }).state.cursor).toBe(9)
  })

  it("survives a pane with no rows", () => {
    const r = run(at({ cursor: 0 }), { kind: "jump", to: "bottom" }, { length: 0, pageSize: 5 })
    expect(r.state.cursor).toBe(0)
  })

  it("resets the cursor when the pane changes, since row 4 here is not row 4 there", () => {
    const r = run(at({ cursor: 7 }), { kind: "pane", pane: "d1" })
    expect(r.state).toMatchObject({ pane: "d1", cursor: 0 })
  })

  it("leaves the cursor alone when focusing the pane that already has focus", () => {
    const r = run(at({ pane: "queues", cursor: 5 }), { kind: "pane", pane: "queues" })
    expect(r.state).toMatchObject({ pane: "queues", cursor: 5 })
  })

  it("cycles panes in both directions", () => {
    expect(run(at(), { kind: "cyclePane", direction: 1 }).state.pane).toBe("queues")
    expect(run(at(), { kind: "cyclePane", direction: -1 }).state.pane).toBe("d1")
  })
})

describe("filtering", () => {
  it("accumulates typed text and rewinds the cursor, because the row set changed", () => {
    let s = at({ cursor: 6, filtering: true })
    s = run(s, { kind: "filterInput", text: "i" }).state
    s = run(s, { kind: "filterInput", text: "n" }).state
    expect(s.filter).toBe("in")
    expect(s.cursor).toBe(0)
  })

  it("deletes a character at a time", () => {
    const s = run(at({ filter: "ing", filtering: true }), { kind: "filterBackspace" }).state
    expect(s.filter).toBe("in")
  })

  it("keeps the filter on enter and discards it on escape", () => {
    const kept = run(at({ filter: "ing", filtering: true }), {
      kind: "endFilter",
      keep: true,
    }).state
    expect(kept).toMatchObject({ filter: "ing", filtering: false })
    const dropped = run(at({ filter: "ing", filtering: true }), {
      kind: "endFilter",
      keep: false,
    }).state
    expect(dropped).toMatchObject({ filter: "", filtering: false })
  })

  it("does not open a row while the filter is being typed, nor when there is no row", () => {
    expect(run(at({ filtering: true }), { kind: "select" }).effect).toBeUndefined()
    expect(run(at(), { kind: "select" }, { length: 0, pageSize: 5 }).effect).toBeUndefined()
    const opened = run(at(), { kind: "select" })
    expect(opened.effect).toBe("select")
    expect(opened.state.detail).toEqual({ pane: "workers", key: "k", name: "row" })
  })
})

describe("escape backs out of one thing at a time", () => {
  it("closes help first, then clears the filter, then does nothing", () => {
    const helped = run(at({ showHelp: true, filter: "ing" }), { kind: "back" }).state
    expect(helped).toMatchObject({ showHelp: false, filter: "ing" })
    const filtered = run(helped, { kind: "back" }).state
    expect(filtered.filter).toBe("")
    expect(run(filtered, { kind: "back" }).state).toEqual(filtered)
  })
})

describe("effects are returned, not performed", () => {
  it("reports quit, refresh and select to the caller", () => {
    expect(run(at(), { kind: "quit" }).effect).toBe("quit")
    expect(run(at(), { kind: "refresh" }).effect).toBe("refresh")
    expect(run(at(), { kind: "select" }).effect).toBe("select")
  })

  it("toggles help in place", () => {
    expect(run(at(), { kind: "help" }).state.showHelp).toBe(true)
    expect(run(at({ showHelp: true }), { kind: "help" }).state.showHelp).toBe(false)
  })
})

describe("a detail is modal", () => {
  const open = at({ detail: { pane: "workers", key: "k", name: "row" } })

  it("ignores navigation and filtering while open", () => {
    expect(run(open, { kind: "pane", pane: "d1" }).state).toEqual(open)
    expect(run(open, { kind: "move", delta: 1 }).state).toEqual(open)
    expect(run(open, { kind: "startFilter" }).state).toEqual(open)
    expect(run(open, { kind: "select" }).effect).toBeUndefined()
  })

  it("still refreshes, quits and toggles help", () => {
    expect(run(open, { kind: "refresh" }).effect).toBe("refresh")
    expect(run(open, { kind: "quit" }).effect).toBe("quit")
    expect(run(open, { kind: "help" }).state.showHelp).toBe(true)
  })

  it("closes on escape before touching the filter", () => {
    const closed = run(at({ detail: open.detail, filter: "ing" }), { kind: "back" }).state
    expect(closed.detail).toBeUndefined()
    expect(closed.filter).toBe("ing")
  })
})

describe("a mouse click", () => {
  it("focuses the clicked pane and row in one step", () => {
    const r = run(at({ pane: "workers", cursor: 7 }), { kind: "focusRow", pane: "d1", index: 3 })
    expect(r.state).toMatchObject({ pane: "d1", cursor: 3 })
    expect(r.effect).toBeUndefined()
  })

  it("is ignored while a detail is open", () => {
    const open = at({ detail: { pane: "workers", key: "k", name: "row" } })
    expect(run(open, { kind: "focusRow", pane: "d1", index: 3 }).state).toEqual(open)
  })
})

describe("the live tail", () => {
  const onWorker = at({ detail: { pane: "workers", key: "api-edge", name: "api-edge" } })

  it("toggles only while a worker detail is open", () => {
    expect(run(onWorker, { kind: "tail" }).state.tailing).toBe(true)
    expect(run({ ...onWorker, tailing: true }, { kind: "tail" }).state.tailing).toBe(false)
  })

  it("does nothing with no detail open, or on a queue or database", () => {
    expect(run(at(), { kind: "tail" }).state.tailing).toBeUndefined()
    const q = at({ detail: { pane: "queues", key: "q1", name: "ingest" } })
    expect(run(q, { kind: "tail" }).state.tailing).toBeUndefined()
    const d = at({ detail: { pane: "d1", key: "d1", name: "store" } })
    expect(run(d, { kind: "tail" }).state.tailing).toBeUndefined()
  })

  it("stops when the detail closes, so nothing streams behind a closed panel", () => {
    const closed = run({ ...onWorker, tailing: true }, { kind: "back" }).state
    expect(closed.detail).toBeUndefined()
    expect(closed.tailing).toBe(false)
  })
})
