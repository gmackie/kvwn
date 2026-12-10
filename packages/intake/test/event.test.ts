import { describe, expect, it } from "vitest"
import { parseEnvelope } from "../src/envelope.ts"
import { EventError, normalizeEvent, timestampMs } from "../src/event.ts"
import { scrubEvent } from "../src/scrub.ts"
import { firstItem, fixtureBytes, fixtureJson } from "./helpers.ts"

/** Normalise a recorded event as the station will: at the moment the SDK sent it. */
function recorded(name: string) {
  const envelope = parseEnvelope(fixtureBytes(name))
  const { payload } = firstItem(name)
  const now = Date.parse(String(envelope.header.sent_at)) + 500
  return normalizeEvent(payload, { now, envelopeEventId: envelope.header.event_id })
}

const NOW = Date.parse("2026-12-07T00:00:00Z")

describe("normalizeEvent", () => {
  it("puts the frame where the error was thrown first", () => {
    const event = recorded("node-type-error.recorded.envelope")
    expect(event.title).toBe("TypeError: Cannot read properties of undefined (reading 'price')")
    expect(event.level).toBe("error")
    expect(event.platform).toBe("node")
    expect(event.release).toBe("fixture-app@1.4.2")
    expect(event.environment).toBe("production")
    expect(event.eventId).toMatch(/^[0-9a-f]{32}$/)
    const frames = event.exceptions[0]!.frames
    expect(frames.map((f) => f.fn)).toEqual(["total", "checkout", undefined])
    expect(frames[0]).toMatchObject({ file: "/srv/app/src/checkout.mjs", inApp: true })
    expect(event.exceptions[0]!.handled).toBe(true)
    expect(event.culprit).toBe("total (/srv/app/src/checkout.mjs)")
  })

  it("titles captureMessage by its text, though the SDK sends it as a typeless exception", () => {
    const event = recorded("node-message.recorded.envelope")
    expect(event.exceptions).toHaveLength(1)
    expect(event.exceptions[0]).toMatchObject({ type: "", synthetic: true })
    expect(event.exceptions[0]!.frames[0]!.file).toBe("/srv/app/src/checkout.mjs")
    expect(event.level).toBe("warning")
    expect(event.title).toMatch(/^Payment webhook retried 3 times for order /)
    expect(
      normalizeEvent(
        { exception: { values: [{ value: "only this", mechanism: { synthetic: true } }] } },
        { now: NOW },
      ).title,
    ).toBe("only this")
  })

  it("keeps the app's own fingerprint and tags", () => {
    const event = recorded("node-custom-fingerprint.recorded.envelope")
    expect(event.fingerprint).toEqual(["{{ default }}", "tenant-eu"])
    expect(event.tags.feature).toBe("export")
  })

  it("reads an uncaught error from a real Worker (@sentry/cloudflare)", () => {
    const event = recorded("cloudflare-scheduled-error.recorded.envelope")
    expect(event.title).toBe("TypeError: Cannot read properties of undefined (reading 'prepare')")
    expect(event.sdk).toEqual({ name: "sentry.javascript.cloudflare", version: "11.14.0" })
    expect(event.platform).toBe("javascript")
    expect(event.exceptions[0]).toMatchObject({
      handled: false,
      mechanism: "auto.faas.cloudflare.scheduled",
      synthetic: false,
    })
    // The whole Worker is one bundle, so every frame is in the same file.
    const frames = event.exceptions[0]!.frames
    expect(frames.length).toBeGreaterThan(3)
    expect(new Set(frames.map((f) => f.file))).toEqual(new Set(["/srv/worker/script-0.mjs"]))
    expect(frames[0]!.fn).toBe("Object.scheduled")
    expect(event.tags).toEqual({ worker: "demo-api", install: "demo-shop" })
    expect(event.runtime).toBe("cloudflare")
    expect(event.userId).toBeUndefined()
  })

  it("reads a React Native JavaScript error and its source-map debug id", () => {
    const event = normalizeEvent(fixtureJson("rn-js-error.synthetic.json"), { now: NOW })
    expect(event.level).toBe("fatal")
    expect(event.exceptions[0]!.handled).toBe(false)
    expect(event.exceptions[0]!.frames[0]).toMatchObject({
      file: "app:///index.android.bundle",
      line: 1,
      column: 1270455,
    })
    expect(event.debugImages).toEqual([
      {
        type: "sourcemap",
        debugId: "c941d872-af1f-4f0c-a7ff-ad3d295fe153",
        codeFile: "app:///index.android.bundle",
      },
    ])
    expect(event.os).toBe("Android 14")
    expect(event.device).toBe("Pixel 8")
    expect(event.sdk).toEqual({ name: "sentry.javascript.react-native", version: "8.28.1" })
    expect(event.userId).toBe("u_8812")
  })

  it("takes a native crash's stack from the crashed thread", () => {
    const event = normalizeEvent(fixtureJson("ios-native-crash.synthetic.json"), { now: NOW })
    expect(event.title).toBe("EXC_BAD_ACCESS: Attempted to dereference null pointer.")
    expect(event.timestamp).toBe(Date.parse("2026-12-06T22:15:03.000Z"))
    const frames = event.exceptions[0]!.frames
    expect(frames).toHaveLength(3)
    expect(frames[0]).toMatchObject({ instructionAddr: "0x0000000104a5c3f8", inApp: true })
    expect(frames[0]!.package).toMatch(/ExampleApp$/)
    expect(event.debugImages[0]).toMatchObject({ type: "macho" })
  })

  it("replaces a clock that is far off, and survives junk", () => {
    const old = normalizeEvent({ message: "x", timestamp: 1_000_000 }, { now: NOW })
    expect(old.timestamp).toBe(NOW)
    const future = normalizeEvent({ message: "x", timestamp: NOW / 1000 + 86_400 }, { now: NOW })
    expect(future.timestamp).toBe(NOW)
    const held = normalizeEvent({ message: "x", timestamp: NOW / 1000 - 5 * 86_400 }, { now: NOW })
    expect(held.timestamp).toBe(NOW - 5 * 86_400_000)

    const junk = normalizeEvent(
      {
        exception: { values: [null, 7, { stacktrace: { frames: [null, {}, "x"] } }] },
        tags: [["a", 1], "b"],
        level: "LOUD",
        event_id: 12,
        fingerprint: "nope",
      },
      { now: NOW, envelopeEventId: "ABCDEF01-2345-6789-ABCD-EF0123456789" },
    )
    expect(junk.eventId).toBe("abcdef0123456789abcdef0123456789")
    expect(junk.title).toBe("Error")
    expect(junk.level).toBe("error")
    expect(junk.tags).toEqual({ a: "1" })
    expect(junk.fingerprint).toBeUndefined()
    expect(normalizeEvent({}, { now: NOW }).title).toBe("<no message>")
    expect(() => normalizeEvent([], { now: NOW })).toThrow(EventError)
  })

  it("reads timestamps as seconds or ISO strings", () => {
    expect(timestampMs(1796624063.065)).toBe(1796624063065)
    expect(timestampMs("1796624063")).toBe(1796624063000)
    expect(timestampMs("2026-12-07T04:00:00.000Z")).toBe(Date.parse("2026-12-07T04:00:00Z"))
    expect(timestampMs("soon")).toBeUndefined()
  })

  it("gives the same result on a scrubbed event, apart from what scrubbing removes", () => {
    const { payload } = firstItem("node-type-error.recorded.envelope")
    const now = NOW + 86_400_000
    expect(normalizeEvent(scrubEvent(payload).event, { now })).toEqual(
      normalizeEvent(payload, { now }),
    )
  })
})
