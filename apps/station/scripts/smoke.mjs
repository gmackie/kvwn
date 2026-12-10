#!/usr/bin/env node
// Sends the recorded fixtures to a station and checks what comes back.
//
//   node apps/station/scripts/smoke.mjs <dsn> [--token <read-token>] [--flood]
//
// The DSN decides where it goes, so this works against `wrangler dev` and against the deployed
// station alike. It creates real issues in the DSN's project: use a project made for testing.
//   --token  also read the issues back through the API
//   --flood  also send one error 40 times and expect the 31st onwards to be refused
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const args = process.argv.slice(2)
const dsn = args.find((a) => !a.startsWith("--") && a.includes("@"))
const token = args.includes("--token") ? args[args.indexOf("--token") + 1] : undefined
if (!dsn) {
  console.error("usage: smoke.mjs <dsn> [--token <read-token>] [--flood]")
  process.exit(1)
}
const url = new URL(dsn)
const base = `${url.protocol}//${url.host}`
const project = url.pathname.replace(/\//g, "")
const endpoint = `${base}/api/${project}/envelope/?sentry_version=7&sentry_key=${url.username}&sentry_client=kvwn-smoke/1`
const fixtures = join(
  dirname(fileURLToPath(import.meta.url)),
  "../../../packages/intake/test/fixtures",
)

let failures = 0
function check(name, ok, detail = "") {
  if (!ok) failures++
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? `  ${detail}` : ""}`)
}

/** A fixture with a fresh event id, so a second run is not a replay of the first. */
function fixture(name) {
  const id = crypto.randomUUID().replace(/-/g, "")
  return readFileSync(join(fixtures, name), "utf8").replace(
    /"event_id":"[0-9a-f]{32}"/g,
    `"event_id":"${id}"`,
  )
}
const send = (body, headers = {}) => fetch(endpoint, { method: "POST", body, headers })

for (const name of [
  "node-type-error",
  "node-message",
  "node-private-data",
  "session-init",
  "sessions-aggregate",
]) {
  const response = await send(fixture(`${name}.recorded.envelope`))
  check(`accepts ${name}`, response.status === 200, `HTTP ${response.status}`)
  if (name === "node-type-error") {
    const limits = response.headers.get("x-sentry-rate-limits") ?? ""
    check(
      "tells SDKs to stop sending what it does not keep",
      limits.includes(":unsupported"),
      limits.slice(0, 60),
    )
  }
}
const wrongKey = await fetch(endpoint.replace(url.username, "0".repeat(32)), {
  method: "POST",
  body: fixture("node-type-error.recorded.envelope"),
})
check("refuses an unknown key", wrongKey.status === 403, `HTTP ${wrongKey.status}`)
check("refuses a body that is not an envelope", (await send("not an envelope")).status === 400)

if (args.includes("--flood")) {
  const body = fixture("node-chained-error.recorded.envelope")
  const statuses = []
  for (let i = 0; i < 40; i++) statuses.push((await send(body)).status)
  const refused = statuses.filter((s) => s === 429).length
  // The limiter is approximate by design, so allow a little either way.
  check(
    "refuses a repeating error after about 30 a minute",
    refused >= 5 && refused <= 15,
    `${refused} of 40 refused`,
  )
}

if (token) {
  await new Promise((resolve) => setTimeout(resolve, 8000)) // the queue delivers within about 5 s
  const response = await fetch(`${base}/v1/issues?project=${project}&limit=5`, {
    headers: { authorization: `Bearer ${token}` },
  })
  const page = response.ok ? await response.json() : { issues: [] }
  check(
    "the API lists the issues",
    response.ok && page.issues.length > 0,
    `${page.issues.length} issue(s)`,
  )
  for (const issue of page.issues)
    console.log(
      `     ${issue.state.padEnd(9)} ${String(issue.events).padStart(3)}×  ${issue.title.slice(0, 70)}`,
    )
  const stored = JSON.stringify(page)
  check(
    "nothing private in what came back",
    !/203\.0\.113\.42|pat@example\.com|hunter2/.test(stored),
  )
}

console.log(failures === 0 ? "\nall checks passed" : `\n${failures} check(s) failed`)
process.exit(failures === 0 ? 0 : 1)
