const encoder = new TextEncoder()
const decoder = new TextDecoder()

async function pipe(bytes: Uint8Array, through: unknown): Promise<Uint8Array> {
  const source = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes)
      controller.close()
    },
  })
  const stream = source.pipeThrough(through as TransformStream<Uint8Array, Uint8Array>)
  return new Uint8Array(await new Response(stream).arrayBuffer())
}

export const gzipJson = (value: unknown): Promise<Uint8Array> =>
  pipe(encoder.encode(JSON.stringify(value)), new CompressionStream("gzip"))

export const gunzipText = async (bytes: Uint8Array): Promise<string> =>
  decoder.decode(await pipe(bytes, new DecompressionStream("gzip")))

export const gunzipJson = async (bytes: Uint8Array): Promise<unknown> =>
  JSON.parse(await gunzipText(bytes))
