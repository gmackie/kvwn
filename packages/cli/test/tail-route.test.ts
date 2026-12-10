import type { TailEvent } from "@kvwn/core"
import { Stream } from "effect"
import { describe, expect, it } from "vitest"
import { sseFrame } from "../src/server/tail.ts"

describe("sseFrame", () => {
  it("encodes an invocation event as a data frame", () => {
    const ev: TailEvent = {
      _tag: "invocation",
      invocation: {
        requestId: "r1",
        timestamp: "2026-09-09T11:00:00.000Z",
        worker: "w",
        trigger: { type: "fetch" },
        outcome: "ok",
        logs: [],
        exceptions: [],
        source: "tail",
      },
    }
    const frame = sseFrame(ev)
    expect(frame.startsWith("data: ")).toBe(true)
    expect(frame.endsWith("\n\n")).toBe(true)
    expect(JSON.parse(frame.slice(6).trim())).toEqual(ev)
  })
  it("never emits bare newlines inside a data payload", () => {
    const ev: TailEvent = { _tag: "info", message: "line1\nline2" }
    const frame = sseFrame(ev)
    expect(frame.split("\n\n")).toHaveLength(2)
    expect(frame.split("\n").filter((l) => l && !l.startsWith("data:"))).toEqual([])
  })
})

import { NodeHttpServer } from "@effect/platform-node"
import { Tail, TailError, type TailShape } from "@kvwn/core"
import { Layer } from "effect"
import { HttpRouter } from "effect/http"
import { tailRoutesLayer } from "../src/server/tail.ts"

const inv = (id: string): TailEvent => ({
  _tag: "invocation",
  invocation: {
    requestId: id,
    timestamp: "2026-09-09T11:00:00.000Z",
    worker: "w",
    trigger: { type: "fetch" },
    outcome: "ok",
    logs: [],
    exceptions: [],
    source: "tail",
  },
})

const handlerFor = (open: TailShape["open"]) =>
  HttpRouter.toWebHandler(
    tailRoutesLayer.pipe(
      Layer.provide(Layer.succeed(Tail, { open })),
      Layer.provide(NodeHttpServer.layerHttpServices),
    ),
    { disableLogger: true },
  )

describe("GET /api/workers/:name/tail", () => {
  it("streams tail events as SSE data frames and ends when the tail ends", async () => {
    const seen: Array<string> = []
    const web = handlerFor((worker) => {
      seen.push(worker)
      return Stream.make(inv("a"), { _tag: "reconnected", at: "t", attempt: 1 }, inv("b"))
    })
    const res = await web.handler(new Request("http://localhost/api/workers/demo-shop/tail"))
    expect(res.status).toBe(200)
    expect(res.headers.get("content-type")).toContain("text/event-stream")
    const text = await res.text()
    const datas = text
      .split("\n")
      .filter((l) => l.startsWith("data: "))
      .map((l) => JSON.parse(l.slice(6)))
    expect(datas.map((d) => d._tag)).toEqual(["invocation", "reconnected", "invocation"])
    expect(seen).toEqual(["demo-shop"])
    await web.dispose()
  })

  it("turns a TailError into a final error event", async () => {
    const web = handlerFor(() => Stream.fail(new TailError({ worker: "w", message: "nope" })))
    const res = await web.handler(new Request("http://localhost/api/workers/w/tail"))
    const text = await res.text()
    expect(text).toContain("event: error")
    expect(text).toContain("nope")
    await web.dispose()
  })
})
