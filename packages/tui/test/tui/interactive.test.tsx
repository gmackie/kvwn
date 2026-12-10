/**
 * Keys through the real component, via OpenTUI's mock keyboard. Bun only.
 */
import { expect, test } from "bun:test"
import { testRender } from "@opentui/react/test-utils"
import { act } from "react"
import { type DetailResult, detailKey } from "../../src/detail.ts"
import type { Pane } from "../../src/keys.ts"
import { Monitor } from "../../src/monitor.tsx"
import type { Row } from "../../src/rows/row.ts"
import { snap } from "./fixture.tsx"

const mount = async (
  details?: ReadonlyMap<string, DetailResult>,
  onSelect?: (p: Pane, r: Row) => void,
  onQuit?: () => void,
) => {
  const s = await testRender(
    <Monitor
      snapshot={snap()}
      account="acc"
      refreshMs={5000}
      now={1_004_000}
      onSelect={onSelect}
      onQuit={onQuit}
      details={details}
    />,
    { width: 120, height: 60 },
  )
  const press = async (key: string, mods?: { ctrl?: boolean; shift?: boolean }) => {
    await act(async () => {
      s.mockInput.pressKey(key, mods)
    })
    // A lone Escape is a possible sequence prefix, so the parser holds it until a short timeout
    // (or a following key). Give it that time before reading the frame.
    if (key === "ESCAPE") {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 150))
      })
    }
    await act(async () => {
      await s.renderOnce()
    })
    return s.captureCharFrame()
  }
  const type = async (text: string) => {
    await act(async () => {
      await s.mockInput.typeText(text)
    })
    await act(async () => {
      await s.renderOnce()
    })
    return s.captureCharFrame()
  }
  return { s, press, type, frame: () => s.captureCharFrame() }
}

test("filters by typed text and clears on escape", async () => {
  const t = await mount()
  try {
    await t.press("/")
    const filtered = await t.type("web")
    expect(filtered).toContain("/web")
    expect(filtered).toContain("web-front")
    expect(filtered).not.toContain("api-edge")
    expect(await t.press("ESCAPE")).toContain("api-edge")
  } finally {
    t.s.renderer.destroy()
  }
})

test("toggles the full help with ? and survives a quick double press", async () => {
  const t = await mount()
  try {
    expect(await t.press("?")).toContain("g/G top/bottom")
    expect(await t.press("?")).not.toContain("g/G top/bottom")
  } finally {
    t.s.renderer.destroy()
  }
})

test("opens the row under the cursor on enter, shows its detail, and closes on escape", async () => {
  const opened: Array<[Pane, string]> = []
  const details = new Map<string, DetailResult>([
    [
      detailKey("workers", "api-edge"),
      {
        status: "ok",
        data: {
          kind: "worker",
          name: "api-edge",
          stat: { requests: 100, errors: 6, p99Ms: 50 },
          settings: undefined,
          settingsFailure: undefined,
          errors: [
            {
              message: "TypeError: boom",
              count: 6,
              firstSeen: "2026-09-15T00:00:00Z",
              lastSeen: "2026-09-15T00:10:00Z",
              sampleRequestIds: [],
              timesKnown: true,
            },
          ],
          errorsFailure: undefined,
        },
      },
    ],
  ])
  const t = await mount(details, (p, r) => opened.push([p, r.name]))
  try {
    const frame = await t.press("RETURN")
    expect(opened).toEqual([["workers", "api-edge"]])
    expect(frame).toContain("TypeError: boom")
    expect(frame).toContain("6×")
    expect(frame).not.toContain("QUEUES")
    expect(frame).toContain("esc back")
    // Navigation is modal while a detail is open.
    expect(await t.press("q")).toContain("TypeError: boom")
    const back = await t.press("ESCAPE")
    expect(back).toContain("QUEUES")
    expect(back).not.toContain("TypeError: boom")
  } finally {
    t.s.renderer.destroy()
  }
})

test("shows loading until the host supplies the detail", async () => {
  const t = await mount(new Map())
  try {
    expect(await t.press("RETURN")).toContain("loading")
  } finally {
    t.s.renderer.destroy()
  }
})

test("moves focus with q, proven by what enter opens, and Q asks to quit", async () => {
  let quit = 0
  const t = await mount(undefined, undefined, () => {
    quit++
  })
  try {
    await t.press("q")
    const frame = await t.press("RETURN")
    // The queues pane sorts worst-first, so Enter opens the dead-letter queue with no consumer.
    expect(frame).toContain("ingest-dlq")
    expect(frame).toContain("queue")
    expect(frame).not.toContain("WORKERS")
    await t.press("ESCAPE")
    await t.press("Q", { shift: true })
    expect(quit).toBe(1)
  } finally {
    t.s.renderer.destroy()
  }
})

test("a click on a row focuses its pane and moves the cursor there", async () => {
  const opened: Array<[Pane, string]> = []
  const t = await mount(new Map(), (p, r) => opened.push([p, r.name]))
  try {
    await act(async () => {
      await t.s.renderOnce()
    })
    // Find the queue row on screen and click it; the frame is the source of truth for where it is.
    const lines = t.frame().split("\n")
    const y = lines.findIndex((l) => l.includes("ingest-main"))
    const x = (lines[y] ?? "").indexOf("ingest-main")
    expect(y).toBeGreaterThan(0)
    await act(async () => {
      await t.s.mockMouse.click(x, y)
    })
    // Enter now opens the clicked row, which proves both the pane and the cursor moved.
    const frame = await t.press("RETURN")
    expect(opened).toEqual([["queues", "ingest-main"]])
    expect(frame).toContain("ingest-main · queue")
  } finally {
    t.s.renderer.destroy()
  }
})

test("t asks the host to tail, and the panel renders what the host sends back", async () => {
  const asked: Array<[boolean, string | undefined]> = []
  const details = new Map<string, DetailResult>([
    [
      detailKey("workers", "api-edge"),
      {
        status: "ok",
        data: {
          kind: "worker",
          name: "api-edge",
          stat: { requests: 100, errors: 6, p99Ms: 50 },
          settings: undefined,
          settingsFailure: undefined,
          errors: [],
          errorsFailure: undefined,
        },
      },
    ],
  ])
  const setup = await testRender(
    <Monitor
      snapshot={snap()}
      account="acc"
      refreshMs={5000}
      now={1_004_000}
      details={details}
      onTail={(on, worker) => asked.push([on, worker])}
      tail={{
        worker: "api-edge",
        status: "live",
        lines: ["07:40:33  ok  200  GET /api/health  1ms", "    !!    TypeError: boom"],
      }}
    />,
    { width: 120, height: 60 },
  )
  try {
    await act(async () => {
      setup.mockInput.pressKey("RETURN")
    })
    await act(async () => {
      setup.mockInput.pressKey("t")
    })
    await act(async () => {
      await setup.renderOnce()
    })
    expect(asked).toEqual([[true, "api-edge"]])
    const frame = setup.captureCharFrame()
    expect(frame).toContain("live tail")
    expect(frame).toContain("streaming")
    expect(frame).toContain("GET /api/health")
    expect(frame).toContain("TypeError: boom")
  } finally {
    setup.renderer.destroy()
  }
})

test("closing the detail asks the host to stop the tail", async () => {
  const asked: Array<[boolean, string | undefined]> = []
  const setup = await testRender(
    <Monitor
      snapshot={snap()}
      account="acc"
      refreshMs={5000}
      now={1_004_000}
      details={new Map()}
      onTail={(on, worker) => asked.push([on, worker])}
    />,
    { width: 120, height: 60 },
  )
  try {
    await act(async () => {
      setup.mockInput.pressKey("RETURN")
    })
    await act(async () => {
      setup.mockInput.pressKey("t")
    })
    await act(async () => {
      setup.mockInput.pressKey("ESCAPE")
    })
    await act(async () => {
      await new Promise((r) => setTimeout(r, 150))
    })
    await act(async () => {
      await setup.renderOnce()
    })
    expect(asked).toEqual([
      [true, "api-edge"],
      [false, "api-edge"],
    ])
  } finally {
    setup.renderer.destroy()
  }
})
