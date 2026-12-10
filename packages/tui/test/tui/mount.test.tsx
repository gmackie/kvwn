/** Each keypress must fire once across store refreshes and root renders. */
import { expect, test } from "bun:test"
import { createTestRenderer } from "@opentui/core/testing"
import { createRoot, useKeyboard } from "@opentui/react"
import { act, type ReactNode, useSyncExternalStore } from "react"
import { Monitor } from "../../src/monitor.tsx"
import { snap } from "./fixture.tsx"

/** The same shape `run.tsx` uses: one root render, updates through a store. */
const mountLikeTheHost = async () => {
  const setup = await createTestRenderer({ width: 120, height: 45 })
  const root = createRoot(setup.renderer)
  let now = 1_004_000
  const listeners = new Set<() => void>()
  const publish = () => {
    now += 1000
    for (const l of listeners) l()
  }
  const Host = (): ReactNode => {
    const v = useSyncExternalStore(
      (l: () => void) => {
        listeners.add(l)
        return () => {
          listeners.delete(l)
        }
      },
      () => now,
    )
    return <Monitor snapshot={snap()} account="acc" refreshMs={5000} now={v} />
  }
  await act(async () => {
    root.render(<Host />)
  })
  const press = async (key: string, mods?: { ctrl?: boolean; shift?: boolean }) => {
    await act(async () => {
      setup.mockInput.pressKey(key, mods)
    })
    await act(async () => {
      await setup.renderOnce()
    })
    return setup.captureCharFrame()
  }
  return { setup, publish, press }
}

test("a toggle still toggles after many refreshes", async () => {
  const t = await mountLikeTheHost()
  try {
    // Roughly a minute of clock ticks and refreshes.
    for (let i = 0; i < 30; i++) {
      await act(async () => {
        t.publish()
      })
    }
    await act(async () => {
      await t.setup.renderOnce()
    })
    // One press, one toggle. With a listener per render this lands on "off" instead.
    expect(await t.press("?")).toContain("g/G top/bottom")
    expect(await t.press("?")).not.toContain("g/G top/bottom")
  } finally {
    t.setup.renderer.destroy()
  }
})

test("typed filter text is not multiplied by the number of refreshes", async () => {
  const t = await mountLikeTheHost()
  try {
    for (let i = 0; i < 12; i++) {
      await act(async () => {
        t.publish()
      })
    }
    await t.press("/")
    await act(async () => {
      await t.setup.mockInput.typeText("web")
    })
    await act(async () => {
      await t.setup.renderOnce()
    })
    const frame = t.setup.captureCharFrame()
    expect(frame).toContain("/web")
    expect(frame).not.toContain("/wwweeebbb")
    expect(frame).toContain("web-front")
    expect(frame).not.toContain("api-edge")
  } finally {
    t.setup.renderer.destroy()
  }
})

test("a keypress fires once after repeated root renders", async () => {
  let fired = 0
  const setup = await createTestRenderer({ width: 40, height: 6 })
  const root = createRoot(setup.renderer)
  const Probe = (): ReactNode => {
    useKeyboard(() => {
      fired++
    })
    return <text>probe</text>
  }
  try {
    for (let i = 0; i < 6; i++) {
      await act(async () => {
        root.render(<Probe />)
      })
    }
    await act(async () => {
      await setup.renderOnce()
    })
    fired = 0
    await act(async () => {
      setup.mockInput.pressKey("x")
    })
    expect(fired).toBe(1)
  } finally {
    setup.renderer.destroy()
  }
})
