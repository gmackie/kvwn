/**
 * Live tail over Server-Sent Events. Keeps a bounded, newest-first buffer of invocations plus the
 * reconnect/info markers the server emits in-band.
 */

import type { Invocation } from "@kvwn/core/api/schema"
import { useEffect, useRef, useState } from "react"

export type LiveStatus = "idle" | "connecting" | "open" | "error" | "failed"

export interface LiveMarker {
  readonly at: string
  readonly attempt?: number | undefined
  readonly message?: string | undefined
}

type TailEvent =
  | { _tag: "invocation"; invocation: Invocation }
  | { _tag: "reconnected"; at: string; attempt: number }
  | { _tag: "info"; message: string }

export interface LiveTail {
  readonly invocations: ReadonlyArray<Invocation>
  readonly markers: ReadonlyArray<LiveMarker>
  readonly status: LiveStatus
  readonly error: string | undefined
  readonly clear: () => void
}

const parseEvent = (raw: string): TailEvent | undefined => {
  try {
    const value = JSON.parse(raw) as { _tag?: unknown }
    if (value._tag === "invocation" || value._tag === "reconnected" || value._tag === "info") {
      return value as TailEvent
    }
  } catch {
    // malformed frame: ignore
  }
  return undefined
}

export const tailUrl = (worker: string) => `/api/workers/${encodeURIComponent(worker)}/tail`

export const useLiveTail = (
  worker: string,
  enabled: boolean,
  options: { readonly limit?: number } = {},
): LiveTail => {
  const limit = options.limit ?? 2000
  const [invocations, setInvocations] = useState<ReadonlyArray<Invocation>>([])
  const [markers, setMarkers] = useState<ReadonlyArray<LiveMarker>>([])
  const [status, setStatus] = useState<LiveStatus>("idle")
  const [error, setError] = useState<string | undefined>(undefined)
  const limitRef = useRef(limit)
  limitRef.current = limit

  useEffect(() => {
    if (!enabled) {
      setStatus("idle")
      return
    }
    if (typeof EventSource === "undefined") {
      setStatus("error")
      setError("EventSource is not available in this browser")
      return
    }
    setStatus("connecting")
    setError(undefined)
    const source = new EventSource(tailUrl(worker))
    source.onopen = () => setStatus("open")
    source.onerror = () => {
      setStatus("error")
      setError("connection lost; the browser will retry")
    }
    // A named `error` event is the server telling us the tail failed for good (no scope, unknown
    // worker, reconnect budget spent). Close so the browser does not retry every 2s.
    source.addEventListener("error", (e) => {
      const data = (e as MessageEvent).data
      if (typeof data !== "string") return
      let message = data
      try {
        message = String((JSON.parse(data) as { message?: string }).message ?? data)
      } catch {
        // keep raw
      }
      source.close()
      setStatus("failed")
      setError(message)
    })
    source.onmessage = (e) => {
      const event = parseEvent(String(e.data))
      if (!event) return
      if (event._tag === "invocation") {
        setInvocations((prev) => [event.invocation, ...prev].slice(0, limitRef.current))
      } else if (event._tag === "reconnected") {
        setMarkers((prev) => [{ at: event.at, attempt: event.attempt }, ...prev].slice(0, 50))
      } else {
        setMarkers((prev) =>
          [{ at: new Date().toISOString(), message: event.message }, ...prev].slice(0, 50),
        )
      }
    }
    return () => source.close()
  }, [worker, enabled])

  return {
    invocations,
    markers,
    status,
    error,
    clear: () => {
      setInvocations([])
      setMarkers([])
    },
  }
}
