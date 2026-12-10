import type { ErrorGroup, Invocation } from "@kvwn/core/api/schema"

export const invocation = (over: Partial<Invocation> & { requestId: string }): Invocation => ({
  timestamp: "2026-09-09T11:00:00.000Z",
  worker: "demo-shop",
  trigger: { type: "fetch", method: "GET", url: "https://worker.example.com/api/a", path: "/api/a" },
  outcome: "ok",
  status: 200,
  durationMs: 12,
  wallTimeMs: 12,
  cpuTimeMs: 3,
  logs: [],
  exceptions: [],
  source: "observability",
  ...over,
})

export const failing: Invocation = invocation({
  requestId: "req-boom",
  outcome: "exception",
  status: 500,
  colo: "LHR",
  versionId: "0123456789abcdef",
  trigger: {
    type: "fetch",
    method: "POST",
    url: "https://worker.example.com/api/checkout",
    path: "/api/checkout",
  },
  durationMs: 250,
  wallTimeMs: 250,
  cpuTimeMs: 40,
  logs: [
    { level: "info", timestamp: "2026-09-09T11:00:00.010Z", message: ["charging", { amount: 42 }] },
    { level: "warn", timestamp: "2026-09-09T11:00:00.020Z", message: ["retrying stripe"] },
  ],
  exceptions: [
    {
      name: "TypeError",
      message: "x is not a function",
      stack: "TypeError: x is not a function\n    at handler (worker.js:10:5)\n    at anonymous",
      frames: [
        {
          raw: "at handler (worker.js:10:5)",
          fn: "handler",
          file: "src/handler.ts",
          line: 42,
          column: 3,
          resolved: true,
          localFile: "/repo/src/handler.ts",
          snippet: { startLine: 41, targetLine: 42, lines: ["const a = 1", "x()", "return a"] },
        },
        { raw: "at anonymous", resolved: false },
      ],
    },
  ],
})

export const ok: Invocation = invocation({ requestId: "req-ok" })

export const group: ErrorGroup = {
  message: "TypeError: x is not a function\n    at handler (worker.js:10:5)",
  count: 7,
  firstSeen: "2026-09-09T10:40:00.000Z",
  lastSeen: "2026-09-09T11:00:00.000Z",
  sampleRequestIds: ["req-boom"],
  sample: failing,
  timesKnown: true,
}
