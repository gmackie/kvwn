/**
 * Generates the agent skill (SKILL.md) from the live CLI help output, so documented flags can
 * never drift from the real command definitions.
 */

import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

export function mainEntryFor(moduleUrl: string): string {
  const file = fileURLToPath(moduleUrl)
  return join(dirname(dirname(file)), file.endsWith(".ts") ? "main.ts" : "main.js")
}

export const SKILL_COMMANDS = [
  "monitor",
  "workers",
  "workers show",
  "logs",
  "errors",
  "deploys",
  "bundle",
  "registry",
  "link",
  "ui",
  "doctor",
  "station",
  "projects",
  "issues",
  "issues show",
  "events",
  "events show",
] as const

export type HelpRunner = (args: ReadonlyArray<string>) => Promise<string>

const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g")
const stripAnsi = (s: string) => s.replace(ANSI, "")

/** Drop the GLOBAL FLAGS section (identical for every command) to keep the skill compact. */
const trimHelp = (help: string) => {
  const idx = help.indexOf("GLOBAL FLAGS")
  return stripAnsi(idx >= 0 ? help.slice(0, idx) : help).trimEnd()
}

export const generateSkill = async (
  help: HelpRunner,
  options: { version: string },
): Promise<string> => {
  const sections = await Promise.all(
    SKILL_COMMANDS.map(async (cmd) => {
      const out = await help([...cmd.split(" "), "--help"])
      return `### \`kvwn ${cmd}\`\n\n\`\`\`\n${trimHelp(out)}\n\`\`\``
    }),
  )
  return `---
name: kvwn
description: Diagnose Cloudflare Workers with the kvwn CLI - recent invocations, grouped errors, deploy history, live tail, and agent-ready context bundles with resolved source. Use when a Cloudflare Worker is failing, returning 5xx, timing out, or when asked to debug, investigate, or explain worker errors, logs, or a bad deploy.
---

# kvwn — Cloudflare Workers diagnosis

Generated from \`kvwn ${options.version}\` (\`kvwn skill install\`). The CLI is the interface; every
command accepts \`--json\` for structured output. Worker names resolve fuzzily (\`shop\` matches
\`shop-web-production\`); an ambiguous name exits 1 and lists candidates.

## Start wide

\`kvwn monitor --once --json\` is one snapshot of the whole account: every worker with its request
and error rates, every queue with backlog, lag, retries and dead-letter counts, and every D1
database with query volume, rows read per query and p90 latency. Use it to find *what* to look at
before using the loop below to find *why*.

Panes fail independently, so read the shape of the answer: a pane reporting \`unavailable\` names the
credential scope it needs, while a row of dashes means no data in the window, which is not the same
as zero. Queue and D1 metrics answer on a plain \`wrangler login\`; only the worker rates need
*Workers Observability: Read*.

## Diagnosis loop

Follow this order. Each step narrows the next.

1. **What is failing?** \`kvwn errors <worker> --since 1h --json\`
   Exception groups with counts, first/last seen, the resolved top frame, and a sample
   invocation. If this fails with exit 2, the credential lacks *Workers Observability: Read*;
   ask for \`CLOUDFLARE_API_TOKEN\` rather than retrying.
2. **Did a release line up with it?** \`kvwn deploys <worker> --json\`
   Compare \`firstSeen\` of each error group with deployment timestamps and version ids.
3. **Get the evidence in one place.** \`kvwn bundle <worker> --since 1h --status error\`
   Prints a directory. **Read \`README.md\` there first** — it has the scope, headline stats,
   error groups, and "Suggested first checks" derived from the data. Then:
   - \`errors.json\` — groups with \`topFrame\` (file:line when resolved)
   - \`invocations.jsonl\` — one invocation per line: request, outcome, timings, logs,
     exceptions with \`frames[]\` (\`resolved: true\` frames carry \`file\`, \`line\`, \`snippetPath\`)
   - \`source/\` — snippets around resolved frames (numbered, target line marked \`>\`)
   - \`repo.json\` — local checkout path, branch, HEAD, \`dirty\`, sourcemap origin.
     **If \`dirty\` is true or \`sourcemaps\` is \`none\`, the code you read may not be the code
     that ran.** Say so in your diagnosis.
   - \`worker.json\` / \`deploys.json\` — bindings (secrets are names only), compat flags, rollout
4. **Reproduce while watching.** \`kvwn logs <worker> --follow\` streams live invocations in the
   same shape as historical ones (\`--json\` emits NDJSON). Hit the route, read the exception.
5. **Narrow.** \`kvwn logs <worker> --request-id <id>\` or \`--path /api/x --status 500\`.

## Errors from the apps themselves

The loop above reads what Cloudflare recorded about a Worker. Apps that report to the **station**
(kvwn's own error tracker, which accepts the Sentry SDKs) are read with a second set of commands.
They cover phones and browsers as well as Workers, and the errors are already grouped into issues.

1. **What is broken, everywhere?** \`kvwn issues --json\`
   Unresolved issues across every project, most recent first. \`state\` is \`new\` (first seen in
   the last day), \`ongoing\`, or \`regressed\` (it was resolved and happened again).
   Narrow with \`--project <slug>\` or \`--query <text>\`.
2. **One issue.** \`kvwn issues show <project> <id> --json\`
   Counts per hour, the releases it spans, the breakdown by OS and device, and \`recentEvents\`.
3. **One occurrence in full.** \`kvwn events show <project> <eventId> --json\`
   The event as the SDK sent it: \`exception.values[].stacktrace.frames\` (oldest call first; the
   last frame is where it was thrown, and \`in_app: true\` marks the app's own code),
   \`breadcrumbs\`, \`contexts\`. kvwn keeps a sample of each issue's events for 30 days, not all.
4. **When it is fixed:** \`kvwn issues resolve <project> <id>\`. Do this only once the fix is
   deployed; a resolved issue that recurs comes back as \`regressed\`.

Private data is removed before the station stores anything: there are no IP addresses, cookies,
auth headers, request bodies or email addresses in an event, and \`[Filtered]\` marks a value that
was removed. Do not ask the user for them.

If these commands exit 2, the station is not set up on this machine: \`kvwn station\` says what is
missing.

## Reading an invocation record

\`\`\`json
{ "requestId": "…", "timestamp": "ISO", "worker": "name", "versionId": "…",
  "trigger": { "type": "fetch|scheduled|queue|alarm|email|rpc|tail|unknown", "method": "POST", "url": "…", "path": "/api/x" },
  "outcome": "ok|exception|exceededCpu|exceededMemory|canceled|unknown", "status": 500,
  "colo": "SEA", "durationMs": 812, "cpuTimeMs": 41, "wallTimeMs": 812,
  "logs": [{ "level": "error", "timestamp": "ISO", "message": ["…"] }],
  "exceptions": [{ "name": "Error", "message": "…", "stack": "…",
     "frames": [{ "raw": "at fn (file:1:2)", "file": "src/x.ts", "line": 88, "column": 12, "fn": "fn", "resolved": true, "snippetPath": "source/src/x.ts.88.txt" }] }],
  "source": "observability|tail" }
\`\`\`

\`exceededCpu\` / \`exceededMemory\` outcomes usually have no exception: look at the route and the
logs before the cut-off.

## Credentials

kvwn talks to the Cloudflare API and nothing else. It uses \`CLOUDFLARE_API_TOKEN\` when set,
otherwise the \`wrangler login\` OAuth token. History, error groups, bundles and fleet metrics need
a token with **Workers Observability: Read**; live tail needs only Workers Tail: Read, which the
wrangler login already has. Run \`kvwn doctor\` when anything is unclear — it names the credential
and account in use and probes each capability, so you never have to guess which one is missing.

## Exit codes

| code | meaning | what to do |
|------|---------|------------|
| 0 | success | |
| 1 | user error (unknown worker, bad flag, observability disabled) | read the message; candidates are listed |
| 2 | auth (no credential, or token lacks the scope) | ask for \`CLOUDFLARE_API_TOKEN\` with Workers Observability: Read |
| 3 | Cloudflare API error | retry once; then report the message verbatim |

## Commands

${sections.join("\n\n")}

## Web UI

\`kvwn ui --open\` starts a local dashboard (fleet, invocations, errors, deploys, config, bundle
dialog) on http://localhost:4747 for a human to look at the same data. Agents should keep using the
CLI.
`
}
