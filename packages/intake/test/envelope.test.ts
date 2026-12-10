import { describe, expect, it } from "vitest"
import { parseAuthHeader, ingestTarget, parseDsn, resolveAuth } from "../src/auth.ts"
import { BodyError, readBody } from "../src/body.ts"
import { EnvelopeError, dataCategory, itemJson, parseEnvelope } from "../src/envelope.ts"
import { buildEnvelope, envelopeFixtures, fixtureBytes, gzip, streamOf } from "./helpers.ts"

const text = (s: string) => new TextEncoder().encode(s)
const reason = (fn: () => unknown): string => {
  try {
    fn()
  } catch (error) {
    return error instanceof EnvelopeError ? error.reason : `threw ${String(error)}`
  }
  return "did not throw"
}

describe("parseEnvelope", () => {
  it("reads every envelope recorded from the real SDK", () => {
    const names = envelopeFixtures()
    expect(names.length).toBeGreaterThanOrEqual(8)
    for (const name of names) {
      const envelope = parseEnvelope(fixtureBytes(name))
      expect(envelope.items, name).toHaveLength(1)
      expect(typeof envelope.header.sent_at, name).toBe("string")
      expect(() => itemJson(envelope.items[0]!), name).not.toThrow()
    }
  })

  it("reads length-prefixed items, including binary ones that contain newlines", () => {
    const binary = new Uint8Array([1, 10, 2, 10, 10, 3])
    const bytes = buildEnvelope({ event_id: "a".repeat(32) }, [
      [{ type: "attachment", filename: "state.bin" }, binary],
      [{ type: "event" }, { message: "after the attachment" }],
    ])
    const envelope = parseEnvelope(bytes)
    expect(envelope.items.map((i) => i.type)).toEqual(["attachment", "event"])
    expect([...envelope.items[0]!.payload]).toEqual([...binary])
    expect(itemJson(envelope.items[1]!)).toEqual({ message: "after the attachment" })
  })

  it("accepts a trailing newline, blank lines between items and an empty payload", () => {
    const envelope = parseEnvelope(
      text('{}\n{"type":"session"}\n{"sid":"x"}\n\n{"type":"attachment","length":0}\n\n'),
    )
    expect(envelope.items.map((i) => [i.type, i.payload.byteLength])).toEqual([
      ["session", 11],
      ["attachment", 0],
    ])
  })

  it("names what is wrong with a malformed envelope", () => {
    expect(reason(() => parseEnvelope(text("")))).toBe("empty")
    expect(reason(() => parseEnvelope(text("  \n")))).toBe("empty")
    expect(reason(() => parseEnvelope(text("not json\n")))).toBe("bad_header")
    expect(reason(() => parseEnvelope(text("[1]\n")))).toBe("bad_header")
    expect(reason(() => parseEnvelope(text('{}\n{"length":2}\nab')))).toBe("bad_item_header")
    expect(reason(() => parseEnvelope(text('{}\n{"type":"event","length":50}\n{}')))).toBe(
      "truncated",
    )
    expect(reason(() => parseEnvelope(text('{}\n{"type":"event","length":2}\n{}extra')))).toBe(
      "truncated",
    )
    const many = `{}\n${'{"type":"session"}\n{}\n'.repeat(4)}`
    expect(reason(() => parseEnvelope(text(many), { maxItems: 3 }))).toBe("too_many_items")
    expect(
      reason(() => itemJson(parseEnvelope(text('{}\n{"type":"event"}\nnope')).items[0]!)),
    ).toBe("bad_payload")
  })

  it("maps item types to the rate-limit categories SDKs match against", () => {
    expect(dataCategory("event")).toBe("error")
    expect(dataCategory("sessions")).toBe("session")
    expect(dataCategory("log")).toBe("log_item")
    expect(dataCategory("replay_recording")).toBe("replay")
    expect(dataCategory("transaction")).toBe("transaction")
  })
})

describe("ingest auth", () => {
  const url = (s: string) => new URL(s, "https://station.invalid")
  const none = () => null

  it("recognises the envelope and legacy store paths only", () => {
    expect(ingestTarget("/api/7/envelope/")).toEqual({ projectId: 7, endpoint: "envelope" })
    expect(ingestTarget("/api/42/store")).toEqual({ projectId: 42, endpoint: "store" })
    expect(ingestTarget("/api/workers")).toBeUndefined()
    expect(ingestTarget("/api/7/minidump/")).toBeUndefined()
    expect(ingestTarget("/api/7a/envelope/")).toBeUndefined()
  })

  it("finds the key in the query, the header, or a tunnelled envelope's dsn", () => {
    const key = "3".repeat(32)
    expect(
      resolveAuth({
        url: url(
          `/api/7/envelope/?sentry_version=7&sentry_key=${key}&sentry_client=sentry.javascript.node%2F11.14.0`,
        ),
        header: none,
      }),
    ).toEqual({
      publicKey: key,
      client: "sentry.javascript.node/11.14.0",
    })
    const header = (name: string) =>
      name === "x-sentry-auth"
        ? `Sentry sentry_version=7, sentry_client=sentry-cocoa/9.4.1, sentry_key=${key}`
        : null
    expect(resolveAuth({ url: url("/api/7/envelope/"), header })).toEqual({
      publicKey: key,
      client: "sentry-cocoa/9.4.1",
    })
    expect(
      resolveAuth({
        url: url("/api/7/envelope/"),
        header: none,
        envelopeHeader: { dsn: `https://${key}@station.invalid/7` },
      })?.publicKey,
    ).toBe(key)
  })

  it("rejects a missing or malformed key", () => {
    expect(resolveAuth({ url: url("/api/7/envelope/"), header: none })).toBeUndefined()
    expect(
      resolveAuth({ url: url("/api/7/envelope/?sentry_key=../../etc"), header: none }),
    ).toBeUndefined()
    expect(parseAuthHeader("Sentry sentry_key=abc ,  sentry_version=7")).toEqual({
      sentry_key: "abc",
      sentry_version: "7",
    })
    expect(parseDsn("https://0123456789abcdef@station.invalid/prefix/12")).toEqual({
      publicKey: "0123456789abcdef",
      host: "station.invalid",
      projectId: 12,
    })
    expect(parseDsn("https://station.invalid/12")).toBeUndefined()
    expect(parseDsn("nope")).toBeUndefined()
  })
})

describe("readBody", () => {
  const limits = { maxCompressed: 2000, maxDecompressed: 10_000 }
  const failure = async (p: Promise<unknown>): Promise<string> =>
    p.then(
      () => "did not throw",
      (e: unknown) => (e instanceof BodyError ? e.reason : `threw ${String(e)}`),
    )

  it("inflates gzip, declared or not, and passes plain bodies through", async () => {
    const plain = fixtureBytes("node-type-error.recorded.envelope")
    const zipped = gzip(plain)
    expect(await readBody(zipped, "gzip", limits)).toEqual(plain)
    expect(await readBody(zipped, null, limits)).toEqual(plain)
    expect(await readBody(plain, null, limits)).toEqual(plain)
    expect(await readBody(streamOf(zipped), "gzip", limits)).toEqual(plain)
    expect((await readBody(null, null, limits)).byteLength).toBe(0)
  })

  it("stops at the size limits, including a small body that inflates to a large one", async () => {
    expect(await failure(readBody(new Uint8Array(2001), null, limits))).toBe("too_large")
    const bomb = gzip(new Uint8Array(200_000))
    expect(bomb.byteLength).toBeLessThan(2000)
    expect(await failure(readBody(bomb, "gzip", limits))).toBe("too_large")
  })

  it("refuses encodings it cannot read and bodies that are not what they claim", async () => {
    expect(await failure(readBody(text("{}"), "br", limits))).toBe("unsupported_encoding")
    expect(await failure(readBody(text("definitely not gzip"), "gzip", limits))).toBe(
      "bad_encoding",
    )
  })
})
