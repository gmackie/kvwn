// Records the fixtures in test/fixtures/*.recorded.envelope.
//
// It runs the real Sentry SDK client with a transport that writes each request body to disk
// instead of sending it, so the bytes are exactly what an SDK puts on the wire. The SDK is not a
// dependency of this repo: pass the path of an installed @sentry/core, for example one inside an
// app that uses it.
//
//   node packages/intake/scripts/record.mjs <path-to>/node_modules/@sentry/core packages/intake/test/fixtures
//
// Everything in the events is made up (203.0.113.0/24 is a documentation address range). The
// fixtures were recorded with @sentry/core 11.14.0.
import { writeFileSync } from "node:fs"
const base = await import(process.argv[2] + "/build/esm/index.js")
const server = await import(process.argv[2] + "/build/esm/server.js")
const core = { ...base, ...server }
const out = process.argv[3]
let n = 0
const names = []
const transport = (options) =>
  core.createTransport(options, async (request) => {
    // The only thing changed after recording: this script's own path, which appears in stack
    // frames and would otherwise differ on every machine.
    const body = Buffer.from(request.body)
      .toString()
      .replaceAll(import.meta.filename, "/srv/app/src/checkout.mjs")
    writeFileSync(`${out}/${names[n] ?? `extra-${n}`}.recorded.envelope`, body)
    n++
    return { statusCode: 200 }
  })
const client = new core.ServerRuntimeClient({
  dsn: "https://0123456789abcdef0123456789abcdef@station.invalid/7",
  transport,
  stackParser: core.createStackParser(core.nodeStackLineParser()),
  integrations: [],
  release: "fixture-app@1.4.2",
  environment: "production",
  platform: "node",
  sendClientReports: true,
})
core.setCurrentClient(client)
client.init()

function total(order) {
  return order.items.length * order.unit.price
}
function checkout() {
  return total({ items: [1, 2] })
}

names.push("node-type-error")
try {
  checkout()
} catch (e) {
  core.captureException(e)
}
await client.flush(2000)

names.push("node-chained-error")
try {
  try {
    JSON.parse("{not json")
  } catch (cause) {
    throw new Error("Could not load settings for user 48213", { cause })
  }
} catch (e) {
  core.captureException(e)
}
await client.flush(2000)

names.push("node-message")
core.captureMessage(
  "Payment webhook retried 3 times for order 7f3c2a1e-9b4d-4c6a-8f1e-2d3c4b5a6978",
  "warning",
)
await client.flush(2000)

names.push("node-custom-fingerprint")
core.withScope((scope) => {
  scope.setFingerprint(["{{ default }}", "tenant-eu"])
  scope.setTag("feature", "export")
  core.captureException(new RangeError("Export too large: 10485760 bytes"))
})
await client.flush(2000)

names.push("node-private-data")
core.withScope((scope) => {
  scope.setUser({
    id: "user-123",
    email: "pat@example.com",
    username: "pat",
    ip_address: "203.0.113.42",
  })
  scope.setExtra("config", {
    apiKey: "example-payments-token",
    retries: 3,
    nested: { password: "hunter2" },
  })
  scope.setContext("device", { name: "Pat's iPhone", model: "iPhone15,2" })
  scope.addBreadcrumb({
    category: "fetch",
    data: {
      url: "https://api.example.com/v1/me?access_token=abc123secret&page=2",
      status_code: 500,
    },
  })
  scope.addBreadcrumb({
    category: "console",
    message:
      "sending Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.c2lnbmF0dXJlLXZhbHVl",
  })
  scope.setSDKProcessingMetadata({})
  core.captureEvent({
    message: "Upstream returned 500 for 203.0.113.42",
    level: "error",
    request: {
      url: "https://app.example.com/api/pay?session=s3cr3t&plan=pro",
      method: "POST",
      headers: {
        Authorization: "Bearer abc.def.ghi",
        Cookie: "sid=abc123; theme=dark",
        "User-Agent": "Mozilla/5.0",
        "X-Forwarded-For": "203.0.113.42",
        "CF-Connecting-IP": "203.0.113.42",
      },
      cookies: { sid: "abc123" },
      data: { card: "4242424242424242", amount: 1200 },
      query_string: "session=s3cr3t&plan=pro",
      env: { REMOTE_ADDR: "203.0.113.42" },
    },
  })
})
await client.flush(2000)

names.push("session-init")
const session = core.makeSession({
  release: "fixture-app@1.4.2",
  environment: "production",
  did: "user-123",
})
client.sendSession(session)
await client.flush(2000)

names.push("session-crashed")
// After its first update an SDK clears `init`, so later updates do not count as new sessions.
core.updateSession(session, { init: false, status: "crashed", errors: 1 })
client.sendSession(session)
await client.flush(2000)

names.push("sessions-aggregate")
client.sendSession({
  aggregates: [{ started: "2026-12-07T04:00:00.000Z", exited: 40, errored: 3, crashed: 1 }],
  attrs: { release: "fixture-app@1.4.2", environment: "production" },
})
await client.flush(2000)

console.log("recorded", n, names.slice(0, n).join(" "))
