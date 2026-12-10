import { readFileSync, readdirSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { gzipSync } from "node:zlib"
import { type EnvelopeItem, itemJson, parseEnvelope } from "../src/envelope.ts"

export const fixturesDir = join(dirname(fileURLToPath(import.meta.url)), "fixtures")

export const fixtureBytes = (name: string): Uint8Array =>
  new Uint8Array(readFileSync(join(fixturesDir, name)))

export const fixtureJson = (name: string): Record<string, unknown> =>
  JSON.parse(readFileSync(join(fixturesDir, name), "utf8")) as Record<string, unknown>

export const envelopeFixtures = (): string[] =>
  readdirSync(fixturesDir)
    .filter((name) => name.endsWith(".envelope"))
    .sort()

/** The first item of a recorded envelope, and its payload as JSON. */
export function firstItem(name: string): { item: EnvelopeItem; payload: Record<string, unknown> } {
  const item = parseEnvelope(fixtureBytes(name)).items[0]!
  return { item, payload: itemJson(item) as Record<string, unknown> }
}

const encoder = new TextEncoder()

/**
 * Build an envelope the way the native SDKs do: every item header carries the payload's byte
 * `length`. The JavaScript SDKs omit it for JSON items, which the recorded fixtures cover.
 */
export function buildEnvelope(
  header: Record<string, unknown>,
  items: ReadonlyArray<readonly [Record<string, unknown>, unknown]>,
  options: { readonly withLength?: boolean } = {},
): Uint8Array {
  const parts: Uint8Array[] = [encoder.encode(JSON.stringify(header))]
  for (const [itemHeader, payload] of items) {
    const body = payload instanceof Uint8Array ? payload : encoder.encode(JSON.stringify(payload))
    const head =
      options.withLength === false ? itemHeader : { ...itemHeader, length: body.byteLength }
    parts.push(encoder.encode(`\n${JSON.stringify(head)}\n`), body)
  }
  const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0))
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.byteLength
  }
  return out
}

export const gzip = (bytes: Uint8Array): Uint8Array => new Uint8Array(gzipSync(bytes))

/** The bytes as a one-chunk stream, the way a request body arrives. */
export const streamOf = (bytes: Uint8Array): ReadableStream<Uint8Array> =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes)
      controller.close()
    },
  })
