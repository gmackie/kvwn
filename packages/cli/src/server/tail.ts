/**
 * `GET /api/workers/:name/tail` — Server-Sent Events over the `Tail` service.
 *
 * Implemented as a plain router route (not an HttpApi endpoint) so the response is a byte stream
 * with the exact SSE framing browsers expect. Each `TailEvent` becomes one `data:` frame; a stream
 * failure becomes a final `event: error` frame. The tail session is deleted when the client
 * disconnects because the stream's scope closes with the response.
 */
import { Tail, type TailEvent } from "@kvwn/core"
import { Effect, Stream } from "effect"
import { HttpRouter, HttpServerResponse } from "effect/http"

const ROUTE = /^\/api\/workers\/([^/]+)\/tail\/?$/

/** One SSE frame. JSON never contains raw newlines, so a single `data:` line is enough. */
export const sseFrame = (event: TailEvent): string => `data: ${JSON.stringify(event)}\n\n`

const errorFrame = (message: string) => `event: error\ndata: ${JSON.stringify({ message })}\n\n`

export const tailRoutesLayer = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const tail = yield* Tail
    yield* router.add("GET", "/api/workers/:name/tail", (request) =>
      Effect.sync(() => {
        const pathname = new URL(request.url, "http://localhost").pathname
        let name = ""
        try {
          name = decodeURIComponent(ROUTE.exec(pathname)?.[1] ?? "")
        } catch {
          return HttpServerResponse.text("bad request: malformed worker name", { status: 400 })
        }
        if (!name) return HttpServerResponse.empty({ status: 404 })
        const frames = Stream.concat(
          Stream.make(`retry: 2000\n: connected ${name}\n\n`),
          tail.open(name).pipe(
            Stream.map(sseFrame),
            Stream.catchTag("TailError", (e) => Stream.make(errorFrame(e.message))),
          ),
        )
        return HttpServerResponse.stream(Stream.encodeText(frames), {
          contentType: "text/event-stream; charset=utf-8",
          headers: {
            "cache-control": "no-cache, no-transform",
            connection: "keep-alive",
            "x-accel-buffering": "no",
          },
        })
      }),
    )
  }),
)
