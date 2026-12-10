/**
 * Reading a request body with a hard ceiling on both its compressed and decompressed size.
 *
 * The decompressed ceiling is enforced while inflating, so a small body that expands to gigabytes
 * is abandoned after `maxDecompressed` bytes and never held in memory.
 */

export type BodyFailure = "too_large" | "bad_encoding" | "unsupported_encoding"

export class BodyError extends Error {
  readonly reason: BodyFailure
  constructor(reason: BodyFailure, message: string) {
    super(message)
    this.name = "BodyError"
    this.reason = reason
  }
}

export interface BodyLimits {
  readonly maxCompressed: number
  readonly maxDecompressed: number
}

export const DEFAULT_BODY_LIMITS: BodyLimits = {
  maxCompressed: 1_000_000,
  maxDecompressed: 5_000_000,
}

async function drain(
  stream: ReadableStream<Uint8Array>,
  max: number,
  what: string,
): Promise<Uint8Array> {
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > max) {
      await reader.cancel().catch(() => undefined)
      throw new BodyError("too_large", `${what} is larger than ${max} bytes`)
    }
    chunks.push(value)
  }
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

function streamOf(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes)
      controller.close()
    },
  })
}

/** `gzip`, `deflate`, or undefined for an uncompressed body. Throws for anything else. */
function formatFor(
  contentEncoding: string | null,
  bytes: Uint8Array,
): "gzip" | "deflate" | undefined {
  const encoding = (contentEncoding ?? "").trim().toLowerCase()
  if (encoding === "gzip" || encoding === "x-gzip") return "gzip"
  if (encoding === "deflate") return "deflate"
  if (encoding === "" || encoding === "identity") {
    // Some clients gzip without saying so. The two magic bytes can never start a JSON header.
    return bytes[0] === 0x1f && bytes[1] === 0x8b ? "gzip" : undefined
  }
  throw new BodyError("unsupported_encoding", `Content-Encoding ${encoding} is not supported`)
}

/**
 * The request body as bytes, decompressed. Throws `BodyError` when it is too large, in an
 * encoding kvwn does not read (brotli, zstd), or not valid for the encoding it claims.
 */
export async function readBody(
  body: ReadableStream<Uint8Array> | Uint8Array | null,
  contentEncoding: string | null,
  limits: BodyLimits = DEFAULT_BODY_LIMITS,
): Promise<Uint8Array> {
  if (body === null) return new Uint8Array(0)
  const compressed =
    body instanceof Uint8Array ? body : await drain(body, limits.maxCompressed, "the request body")
  if (compressed.byteLength > limits.maxCompressed) {
    throw new BodyError(
      "too_large",
      `the request body is larger than ${limits.maxCompressed} bytes`,
    )
  }

  const format = formatFor(contentEncoding, compressed)
  if (!format) {
    if (compressed.byteLength > limits.maxDecompressed) {
      throw new BodyError("too_large", `the body is larger than ${limits.maxDecompressed} bytes`)
    }
    return compressed
  }

  const inflated = streamOf(compressed).pipeThrough(
    new DecompressionStream(format) as unknown as TransformStream<Uint8Array, Uint8Array>,
  )
  try {
    return await drain(inflated, limits.maxDecompressed, "the decompressed body")
  } catch (error) {
    if (error instanceof BodyError) throw error
    throw new BodyError("bad_encoding", `the body is not valid ${format}`)
  }
}
