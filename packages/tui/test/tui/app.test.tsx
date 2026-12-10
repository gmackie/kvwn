/**
 * Frame assertions through OpenTUI's test renderer. Bun only: the native library has no Node
 * build, which is why these live apart from the vitest suite.
 */
import { expect, test } from "bun:test"
import { testRender } from "@opentui/react/test-utils"
import { act } from "react"
import { App, initialState } from "../../src/app.tsx"
import type { PaneFailure } from "../../src/snapshot.ts"
import { db, snap } from "./fixture.tsx"

const failure: PaneFailure = {
  message: "Authentication error",
  fix: "set CLOUDFLARE_API_TOKEN to a token with Workers Observability: Read",
  authRequired: true,
}

const frame = async (over = {}, state = initialState, height = 60) => {
  const s = await testRender(
    <App
      snapshot={snap(over)}
      state={state}
      now={1_004_000}
      account="acc_test"
      refreshMs={5000}
      rows={height}
    />,
    { width: 120, height },
  )
  try {
    await act(async () => {
      await s.renderOnce()
    })
    return s.captureCharFrame()
  } finally {
    s.renderer.destroy()
  }
}

test("shows all three panes with their data, framed and titled", async () => {
  const out = await frame()
  expect(out).toMatch(/[╭╮╰╯]/)
  // Titles live in the border now and carry the count.
  for (const s of [
    "kvwn monitor",
    "WORKERS 2",
    "QUEUES 2",
    "D1 1",
    "api-edge",
    "ingest-main",
    "primary-store",
  ]) {
    expect(out).toContain(s)
  }
})

test("puts the worst row first and marks severity with a character", async () => {
  const out = await frame()
  const lines = out.split("\n")
  const firstWorker = lines.find((l) => l.includes("api-edge") || l.includes("web-front")) ?? ""
  expect(firstWorker).toContain("api-edge")
  // Rows sit inside a bordered box now: strip the border glyph before reading the mark.
  const dlq = lines.find((l) => l.includes("ingest-dlq")) ?? ""
  expect(dlq.replace(/^[\s│┃║|]+/, "").startsWith("!")).toBe(true)
})

test("names the fix when a pane cannot be read, and the others keep working", async () => {
  const out = await frame({ workers: { ok: false, failure } })
  expect(out).toContain("unavailable: Authentication error")
  expect(out).toContain("CLOUDFLARE_API_TOKEN")
  expect(out).toContain("ingest-main")
  expect(out).toContain("primary-store")
})

test("says so when a list loaded but its statistics did not", async () => {
  const out = await frame({
    d1: {
      ok: true,
      data: { databases: [db("d1", "primary-store")], stats: undefined, statsFailure: failure },
    },
  })
  expect(out).toContain("statistics unavailable")
  expect(out).toContain("primary-store")
})

test("collapses unfocused panes to one line on a short terminal", async () => {
  const short = await frame({}, initialState, 24)
  expect(short).toContain("ingest-dlq: messages waiting with no consumer attached")
  expect(short).not.toContain("BACKLOG")
})

test("shows the full help only when asked, and the filter line when filtering", async () => {
  expect(await frame()).toContain("[w]orkers")
  expect(await frame({}, { ...initialState, showHelp: true })).toContain("g/G top/bottom")
  expect(await frame({}, { ...initialState, filter: "ing", filtering: true })).toContain("/ing")
})
