import { describe, expect, it } from "vitest"
import { parseEnvelope } from "../src/envelope.ts"
import { type IntakeEvent, normalizeEvent } from "../src/event.ts"
import {
  defaultFingerprintParts,
  fingerprintOf,
  floodKey,
  frameKey,
  issueIdFor,
  normalizeMessage,
  stableFile,
} from "../src/fingerprint.ts"
import { firstItem, fixtureBytes, fixtureJson } from "./helpers.ts"

const NOW = Date.parse("2026-12-07T00:00:00Z")
const event = (raw: Record<string, unknown>): IntakeEvent => normalizeEvent(raw, { now: NOW })

function recorded(name: string): IntakeEvent {
  const envelope = parseEnvelope(fixtureBytes(name))
  return normalizeEvent(firstItem(name).payload, {
    now: Date.parse(String(envelope.header.sent_at)),
  })
}

const thrown = (type: string, value: string, frames: Array<Record<string, unknown>>) => ({
  exception: { values: [{ type, value, stacktrace: { frames } }] },
})

describe("normalizeMessage", () => {
  it("replaces the parts that vary between occurrences", () => {
    expect(normalizeMessage("Could not load settings for user 48213")).toBe(
      "Could not load settings for user <n>",
    )
    expect(normalizeMessage("order 7f3c2a1e-9b4d-4c6a-8f1e-2d3c4b5a6978 failed")).toBe(
      "order <uuid> failed",
    )
    expect(normalizeMessage("GET https://api.example.com/v1/x?y=1 returned 503")).toBe(
      "GET <url> returned <n>",
    )
    expect(normalizeMessage("mail to pat@example.com bounced")).toBe("mail to <email> bounced")
    expect(normalizeMessage("Cannot read properties of undefined (reading 'price')")).toBe(
      "Cannot read properties of undefined (reading <str>)",
    )
    expect(normalizeMessage("bad pointer 0xdeadbeef  at\n  offset 12")).toBe(
      "bad pointer <hex> at offset <n>",
    )
  })
})

describe("stableFile and frameKey", () => {
  it("drops content hashes from bundle names", () => {
    expect(stableFile("https://app.example.com/assets/index-BxT8QXh2.js?v=3")).toBe(
      "/assets/index.js",
    )
    expect(stableFile("/srv/app/dist/worker.4f9a2c1b.js")).toBe("/srv/app/dist/worker.js")
    expect(stableFile("app:///index.android.bundle")).toBe("/index.android.bundle")
  })

  it("leaves out line numbers and minified names", () => {
    expect(
      frameKey({ fn: "checkout", file: "/srv/app/src/checkout.mjs", line: 31, inApp: true }),
    ).toBe("/srv/app/src/checkout.mjs|checkout")
    expect(frameKey({ fn: "async Xe", file: "/assets/index-BxT8QXh2.js", inApp: true })).toBe(
      "/assets/index.js|",
    )
    expect(frameKey({ fn: "Object.handle", module: "app.routes", inApp: true })).toBe(
      "app.routes|handle",
    )
  })

  it("keys an unsymbolicated native frame on its offset inside the binary", () => {
    const frame = {
      package: "/var/containers/Bundle/Application/X/ExampleApp.app/ExampleApp",
      instructionAddr: "0x0000000104a5c3f8",
      imageAddr: "0x0000000104a50000",
      inApp: true,
    }
    expect(frameKey(frame)).toBe("ExampleApp+0xc3f8|")
    expect(frameKey({ ...frame, fn: "-[AppDelegate crash]" })).toBe(
      "ExampleApp|-[AppDelegate crash]",
    )
  })
})

describe("fingerprintOf", () => {
  it("groups the same error from two builds, whatever data it happened on", async () => {
    const build1 = event(
      thrown("TypeError", "Cannot read properties of undefined (reading 'price')", [
        {
          filename: "https://app.example.com/assets/vendor-AAAA1111.js",
          function: "run",
          in_app: false,
        },
        {
          filename: "https://app.example.com/assets/index-BxT8QXh2.js",
          function: "checkout",
          lineno: 1,
          colno: 2210,
          in_app: true,
        },
        {
          filename: "https://app.example.com/assets/index-BxT8QXh2.js",
          function: "total",
          lineno: 1,
          colno: 880,
          in_app: true,
        },
      ]),
    )
    const build2 = event(
      thrown("TypeError", "Cannot read properties of undefined (reading 'total')", [
        {
          filename: "https://app.example.com/assets/vendor-BBBB2222.js",
          function: "run",
          in_app: false,
        },
        {
          filename: "https://app.example.com/assets/index-Zk91LmQp.js",
          function: "checkout",
          lineno: 1,
          colno: 2984,
          in_app: true,
        },
        {
          filename: "https://app.example.com/assets/index-Zk91LmQp.js",
          function: "total",
          lineno: 1,
          colno: 901,
          in_app: true,
        },
      ]),
    )
    const a = await fingerprintOf(build1)
    const b = await fingerprintOf(build2)
    expect(a.hash).toMatch(/^[0-9a-f]{64}$/)
    expect(a.hash).toBe(b.hash)
    expect(a.issueId).toBe(issueIdFor(a.hash))
    expect(a.issueId).toHaveLength(16)
    expect(a.custom).toBe(false)
  })

  it("separates errors that differ in type, message or the app's own frames", async () => {
    const base = thrown("TypeError", "x is not a function", [
      { filename: "/app/a.js", function: "render", in_app: true },
    ])
    const hashes = await Promise.all(
      [
        base,
        thrown("RangeError", "x is not a function", [
          { filename: "/app/a.js", function: "render", in_app: true },
        ]),
        thrown("TypeError", "y is not iterable", [
          { filename: "/app/a.js", function: "render", in_app: true },
        ]),
        thrown("TypeError", "x is not a function", [
          { filename: "/app/b.js", function: "save", in_app: true },
        ]),
      ].map(async (raw) => (await fingerprintOf(event(raw))).hash),
    )
    expect(new Set(hashes).size).toBe(4)
  })

  it("ignores dependency frames when the app has frames of its own", async () => {
    const own = { filename: "/app/a.js", function: "render", in_app: true }
    const a = await fingerprintOf(
      event(
        thrown("Error", "boom", [
          own,
          { filename: "/app/node_modules/lib/x.js", function: "emit", in_app: false },
        ]),
      ),
    )
    const b = await fingerprintOf(
      event(
        thrown("Error", "boom", [
          own,
          { filename: "/app/node_modules/other/y.js", function: "dispatch", in_app: false },
        ]),
      ),
    )
    expect(a.hash).toBe(b.hash)
  })

  it("uses only the top three of the app's frames", () => {
    const frames = ["one", "two", "three", "four", "five"].map((fn) => ({
      filename: "/app/a.js",
      function: fn,
      in_app: true,
    }))
    expect(defaultFingerprintParts(event(thrown("Error", "boom", frames)))).toEqual([
      "Error",
      "boom",
      "/app/a.js|five",
      "/app/a.js|four",
      "/app/a.js|three",
    ])
  })

  it("groups message events by their normalised text", async () => {
    const a = await fingerprintOf(event({ message: "Payment webhook retried 3 times" }))
    const b = await fingerprintOf(event({ message: "Payment webhook retried 12 times" }))
    const c = await fingerprintOf(event({ message: "Payment webhook gave up" }))
    expect(a.hash).toBe(b.hash)
    expect(a.hash).not.toBe(c.hash)
  })

  it("honours the app's fingerprint, where {{ default }} stands for kvwn's own", async () => {
    const recordedEvent = recorded("node-custom-fingerprint.recorded.envelope")
    const custom = await fingerprintOf(recordedEvent)
    const plain = await fingerprintOf({ ...recordedEvent, fingerprint: undefined })
    const onlyDefault = await fingerprintOf({ ...recordedEvent, fingerprint: ["{{default}}"] })
    const otherTenant = await fingerprintOf({
      ...recordedEvent,
      fingerprint: ["{{ default }}", "tenant-us"],
    })
    const fixed = await fingerprintOf({ ...recordedEvent, fingerprint: ["export-too-large"] })
    const fixedElsewhere = await fingerprintOf({
      ...event({ message: "something else entirely" }),
      fingerprint: ["export-too-large"],
    })
    expect(custom.custom).toBe(true)
    expect(custom.hash).not.toBe(plain.hash)
    expect(onlyDefault).toEqual(plain)
    expect(otherTenant.hash).not.toBe(custom.hash)
    expect(fixed.hash).toBe(fixedElsewhere.hash)
  })

  it("groups the recorded Node errors apart and a native crash by offset", async () => {
    const a = await fingerprintOf(recorded("node-type-error.recorded.envelope"))
    const b = await fingerprintOf(recorded("node-chained-error.recorded.envelope"))
    expect(a.hash).not.toBe(b.hash)
    expect(defaultFingerprintParts(event(fixtureJson("ios-native-crash.synthetic.json")))).toEqual([
      "EXC_BAD_ACCESS",
      "Attempted to dereference null pointer.",
      "ExampleApp+0xc3f8|",
      "ExampleApp+0x11b20|",
    ])
  })
})

describe("floodKey", () => {
  it("is the same for repeats of an error and differs between errors", () => {
    const a = floodKey(event(thrown("Error", "Could not load settings for user 48213", [])))
    const b = floodKey(
      event(thrown("Error", "Could not load settings for user 9", [{ filename: "/x.js" }])),
    )
    const c = floodKey(event(thrown("Error", "Could not save settings", [])))
    expect(a).toMatch(/^[0-9a-f]{8}$/)
    expect(a).toBe(b)
    expect(a).not.toBe(c)
  })
})
