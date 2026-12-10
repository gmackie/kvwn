import { Context, Effect, FileSystem, Layer, Path } from "effect"
import { type ErrorGroup, type StatusFilter, Telemetry } from "../cloudflare/telemetry.ts"
import {
  type Deployment,
  type Version,
  type WorkerSettings,
  Workers,
} from "../cloudflare/workers.ts"
import { BundleWriteError, type CloudflareApiError } from "../errors.ts"
import type { Invocation, StackFrame } from "../model/invocation.ts"
import type { RepoInfo } from "../source/repo.ts"
import { type ResolvedFrame, SourceResolver } from "../source/resolver.ts"

// ── Model ───────────────────────────────────────────────────────────

export interface BundleFilters {
  readonly status?: StatusFilter | undefined
  readonly path?: string | undefined
  readonly requestId?: string | undefined
  readonly search?: string | undefined
}

/** Everything the README and the JSON files are rendered from. */
export interface BundleModel {
  readonly worker: string
  readonly warnings?: ReadonlyArray<string> | undefined
  readonly window: { readonly from: string; readonly to: string }
  readonly filters: BundleFilters
  readonly settings: WorkerSettings | undefined
  readonly deployments: ReadonlyArray<Deployment>
  readonly versions: ReadonlyArray<Version>
  readonly errorGroups: ReadonlyArray<ErrorGroup>
  readonly invocations: ReadonlyArray<Invocation>
  readonly repo: RepoInfo | undefined
  readonly sourcemaps: "deployed" | "local" | "none"
}

export interface BundleParams {
  readonly worker: string
  readonly from: number
  readonly to: number
  readonly limit?: number | undefined
  readonly status?: StatusFilter | undefined
  readonly path?: string | undefined
  readonly requestId?: string | undefined
  readonly search?: string | undefined
  /** Exact output directory (created). Overrides `bundlesRoot`. */
  readonly outDir?: string | undefined
  /** Root for auto-named bundles (default ~/.kvwn/bundles). */
  readonly bundlesRoot?: string | undefined
  readonly topErrors?: number | undefined
}

export interface BundleResult {
  readonly dir: string
  readonly readmePath: string
  readonly stats: {
    readonly invocations: number
    readonly errorGroups: number
    readonly resolvedFrames: number
    readonly unresolvedFrames: number
    readonly snippets: number
  }
  readonly checks: ReadonlyArray<string>
}

export interface BundleShape {
  readonly build: (
    params: BundleParams,
  ) => Effect.Effect<BundleResult, CloudflareApiError | BundleWriteError>
}

export class Bundle extends Context.Service<Bundle, BundleShape>()("kvwn/Bundle") {}

// ── Pure helpers ────────────────────────────────────────────────────

const hhmm = (iso: string) => iso.slice(11, 16)
const short = (id: string) => id.slice(0, 8)
const isFailure = (i: Invocation) =>
  i.outcome !== "ok" || (i.status !== undefined && i.status >= 500)

const dominant = <T>(items: ReadonlyArray<T>, key: (t: T) => string | undefined) => {
  const counts = new Map<string, number>()
  for (const item of items) {
    const k = key(item)
    if (k) counts.set(k, (counts.get(k) ?? 0) + 1)
  }
  let best: { key: string; count: number } | undefined
  for (const [k, c] of counts) if (!best || c > best.count) best = { key: k, count: c }
  return best
}

/** Evidence-driven "start here" pointers. Always returns at least one line. */
export const suggestChecks = (m: BundleModel): ReadonlyArray<string> => {
  const out: Array<string> = []
  const from = Date.parse(m.window.from)
  const to = Date.parse(m.window.to)
  const inWindow = m.deployments.filter((d) => {
    const t = Date.parse(d.createdOn)
    return t >= from && t <= to
  })
  for (const d of inWindow) {
    const v = d.versions.map((x) => `${short(x.versionId)}@${x.percentage}%`).join(", ")
    out.push(
      `A deploy landed inside the window at ${hhmm(d.createdOn)} UTC (deployment ${short(d.id)}, versions ${v}, trigger: ${d.triggeredBy ?? "unknown"}). Compare errors before and after it.`,
    )
  }
  for (const g of m.errorGroups) {
    if (!g.timesKnown) continue
    const first = Date.parse(g.firstSeen)
    const after = m.deployments
      .filter((d) => Date.parse(d.createdOn) <= first)
      .sort((a, b) => Date.parse(b.createdOn) - Date.parse(a.createdOn))[0]
    if (after && first - Date.parse(after.createdOn) < 6 * 3_600_000) {
      const v = after.versions.map((x) => x.versionId).join(", ")
      out.push(
        `Error "${g.message.split("\n")[0]}" was first seen at ${hhmm(g.firstSeen)} UTC, shortly after deployment ${short(after.id)} (version ${v}). Diff that version against the previous one.`,
      )
    }
  }
  const currentVersion = m.deployments[0]?.versions[0]?.versionId
  if (currentVersion) {
    const stale = m.invocations.filter(
      (i) => i.versionId !== undefined && i.versionId !== currentVersion,
    )
    if (stale.length > 0) {
      const versions = [...new Set(stale.map((i) => i.versionId))].join(", ")
      out.push(
        `${stale.length} of ${m.invocations.length} invocations ran on version ${versions}, not the current deployment ${currentVersion}. Frames and snippets resolve against current code; treat them as approximate for those invocations.`,
      )
    }
  }
  const failures = m.invocations.filter(isFailure)
  if (failures.length >= 2) {
    const path = dominant(failures, (i) => i.trigger.path)
    if (path && path.count / failures.length >= 0.6) {
      out.push(
        `${path.count} of ${failures.length} failing invocations hit ${path.key}. Start with that route's handler.`,
      )
    }
    const colo = dominant(failures, (i) => i.colo)
    if (
      colo &&
      colo.count / failures.length >= 0.6 &&
      new Set(failures.map((i) => i.colo)).size > 1
    ) {
      out.push(
        `${colo.count} of ${failures.length} failures came from colo ${colo.key}. Check region-specific dependencies (Hyperdrive, DO location, upstream latency).`,
      )
    }
    const cpu = failures.filter(
      (i) => i.outcome === "exceededCpu" || i.outcome === "exceededMemory",
    )
    if (cpu.length > 0) {
      const route = dominant(cpu, (i) => i.trigger.path)
      out.push(
        `${cpu.length} invocation(s) exceeded the CPU/memory limit${route ? ` (mostly ${route.key})` : ""}. Look for synchronous loops, large JSON parsing, or unbounded queries on that path.`,
      )
    }
  }
  if (m.repo?.dirty) {
    out.push(
      `The local checkout at ${m.repo.path} has uncommitted changes; the deployed code may differ from what you are reading.`,
    )
  }
  if (out.length === 0) {
    out.push(
      "Nothing stands out structurally. Read errors.json for the top exception groups, then open the sample invocation for each in invocations.jsonl.",
    )
  }
  return out
}

const filtersLine = (f: BundleFilters) =>
  Object.entries(f)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => `${k === "requestId" ? "request-id" : k}=${String(v)}`)
    .join(" ") || "(none)"

const topFrame = (inv: Invocation | undefined): StackFrame | undefined =>
  inv?.exceptions[0]?.frames.find((f) => f.resolved) ?? inv?.exceptions[0]?.frames[0]

export const renderReadme = (
  m: BundleModel,
  opts?: { checks?: ReadonlyArray<string>; snippetCount?: number },
): string => {
  const checks = opts?.checks ?? suggestChecks(m)
  const failures = m.invocations.filter(isFailure).length
  const lines: Array<string> = []
  lines.push(`# kvwn bundle: ${m.worker}`, "")
  lines.push(
    "> Generated by kvwn for an agent or human debugging this Cloudflare Worker. Files in this directory may contain sensitive log content; do not commit or share it.",
    "",
  )
  lines.push("## Scope", "")
  lines.push(`- Worker: \`${m.worker}\``)
  lines.push(`- Window: ${m.window.from} → ${m.window.to} (UTC)`)
  lines.push(`- Filters: ${filtersLine(m.filters)}`)
  lines.push(`- Invocations captured: ${m.invocations.length} (${failures} failing)`)
  lines.push(`- Error groups: ${m.errorGroups.length}`)
  lines.push(
    `- Sourcemaps: ${m.sourcemaps === "none" ? "none found (frames are raw)" : m.sourcemaps}`,
  )
  if (m.repo) {
    lines.push(
      `- Local checkout: \`${m.repo.path}\` @ ${m.repo.branch} ${m.repo.head.slice(0, 8)}${m.repo.dirty ? " (dirty)" : ""}`,
    )
  } else {
    lines.push("- Local checkout: not found (run `kvwn link <worker> <path>` to pin one)")
  }
  lines.push("")
  if (m.settings) {
    const current = m.deployments[0]
    lines.push("## Worker", "")
    lines.push(
      `- Compatibility: ${m.settings.compatibilityDate ?? "-"} [${m.settings.compatibilityFlags.join(", ") || "no flags"}]`,
    )
    lines.push(
      `- Observability: ${m.settings.observability.enabled ? `enabled (sampling ${m.settings.observability.headSamplingRate ?? 1})` : "disabled"}`,
    )
    if (current) {
      lines.push(
        `- Current deployment: ${short(current.id)} at ${current.createdOn} → ${current.versions.map((v) => `${v.versionId} (${v.percentage}%)`).join(", ")}`,
      )
    }
    const kinds = new Map<string, Array<string>>()
    for (const b of m.settings.bindings) kinds.set(b.type, [...(kinds.get(b.type) ?? []), b.name])
    lines.push(
      `- Bindings: ${[...kinds.entries()].map(([t, names]) => `${t} (${names.length}: ${names.slice(0, 6).join(", ")}${names.length > 6 ? ", …" : ""})`).join("; ") || "none"}`,
    )
    lines.push("")
  }
  lines.push("## Suggested first checks", "")
  for (const c of checks) lines.push(`1. ${c}`)
  lines.push("")
  lines.push("## Error groups", "")
  if (m.errorGroups.length === 0) lines.push("_No exception groups in the window._")
  for (const g of m.errorGroups) {
    const frame = topFrame(g.sample)
    const where = frame?.file
      ? `${frame.file}:${frame.line ?? "?"}${frame.fn ? ` in ${frame.fn}` : ""}`
      : (frame?.raw ?? "no frame")
    lines.push(`### ${g.message.split("\n")[0]}`, "")
    lines.push(
      `- Count: ${g.count} · first seen ${g.firstSeen} · last seen ${g.lastSeen}${g.timesKnown ? "" : " (approx.: from a sample, not a min/max query)"}`,
    )
    lines.push(`- Top frame: ${where}`)
    if (g.sample)
      lines.push(
        `- Sample: request ${g.sample.requestId} · ${g.sample.trigger.method ?? ""} ${g.sample.trigger.path ?? g.sample.trigger.url ?? g.sample.trigger.type} · status ${g.sample.status ?? "-"} · ${g.sample.outcome}`,
      )
    lines.push("")
  }
  lines.push("## Recent deployments", "")
  if (m.deployments.length === 0) lines.push("_none_")
  for (const d of m.deployments.slice(0, 10)) {
    const versions = d.versions
      .map((v) => {
        const meta = m.versions.find((x) => x.id === v.versionId)
        return `${meta ? `#${meta.number} ` : ""}${short(v.versionId)}@${v.percentage}%`
      })
      .join(", ")
    lines.push(
      `- ${d.createdOn} · ${versions} · by ${d.authorEmail ?? "?"} · ${d.triggeredBy ?? ""}`,
    )
  }
  lines.push("")
  lines.push("## Files", "")
  lines.push(
    "- `worker.json` — resolved settings, bindings (secrets are names only), observability config",
  )
  lines.push("- `deploys.json` — deployments joined with version metadata")
  lines.push(
    "- `errors.json` — exception groups with counts, first/last seen, resolved top frame, sample request ids",
  )
  lines.push(
    "- `invocations.jsonl` — one invocation per line: request, outcome, timings, logs, exceptions with raw and resolved frames (`snippetPath` points into `source/`)",
  )
  lines.push(`- \`source/\` — ${opts?.snippetCount ?? 0} source snippet(s) around resolved frames`)
  lines.push("- `repo.json` — local checkout path, branch, HEAD, dirty flag, sourcemap origin")
  lines.push("")
  lines.push("## Reproduce this selection", "")
  const flags = [
    `--since ${m.window.from}`,
    `--until ${m.window.to}`,
    m.filters.status !== undefined ? `--status ${m.filters.status}` : "",
    m.filters.path ? `--path '${m.filters.path}'` : "",
    m.filters.requestId ? `--request-id ${m.filters.requestId}` : "",
    m.filters.search ? `--search '${m.filters.search}'` : "",
  ].filter(Boolean)
  lines.push(
    "```",
    `kvwn logs ${m.worker} ${flags.join(" ")}`,
    `kvwn errors ${m.worker} --since ${m.window.from} --until ${m.window.to}`,
    "```",
    "",
  )
  return lines.join("\n")
}

// ── Service ─────────────────────────────────────────────────────────

/** Bundle-relative snippet path; `..` segments are removed so the path stays under `source/`. */
export const snippetRelativePath = (file: string, line: number): string => {
  const stack: Array<string> = []
  for (const seg of file.split(/[\\/]+/)) {
    if (seg === "" || seg === ".") continue
    if (seg === "..") {
      stack.pop() // a leading `..` has nothing to pop and is simply dropped
      continue
    }
    stack.push(seg)
  }
  return `source/${stack.join("/") || "unknown"}.${line}.txt`
}

export const layerBundle = Layer.effect(
  Bundle,
  Effect.gen(function* () {
    const workers = yield* Workers
    const telemetry = yield* Telemetry
    const resolver = yield* SourceResolver
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path

    const build = (params: BundleParams) =>
      Effect.gen(function* () {
        const worker = params.worker
        const [settings, deployments, versions] = yield* Effect.all(
          [workers.settings(worker), workers.deployments(worker), workers.versions(worker)],
          { concurrency: 3 },
        )
        const [page, errorGroups] = yield* Effect.all(
          [
            telemetry.events({
              worker,
              from: params.from,
              to: params.to,
              limit: params.limit ?? 200,
              status: params.status,
              path: params.path,
              requestId: params.requestId,
              search: params.search,
            }),
            telemetry.errorGroups({
              worker,
              from: params.from,
              to: params.to,
              top: params.topErrors ?? 10,
            }),
          ],
          { concurrency: 2 },
        )

        // Resolve every distinct frame once.
        const allInvocations = [
          ...page.invocations,
          ...errorGroups.flatMap((g) =>
            g.sample && !page.invocations.some((i) => i.requestId === g.sample?.requestId)
              ? [g.sample]
              : [],
          ),
        ]
        const frameKey = (f: StackFrame) =>
          `${f.file ?? ""}:${f.line ?? ""}:${f.column ?? ""}|${f.raw}`
        const distinct = new Map<string, StackFrame>()
        for (const inv of allInvocations)
          for (const ex of inv.exceptions) for (const f of ex.frames) distinct.set(frameKey(f), f)
        const resolved = yield* resolver.resolve(worker, [...distinct.values()])
        if (resolved.frames.length !== distinct.size) {
          return yield* Effect.die(
            new Error(
              `SourceResolver returned ${resolved.frames.length} frames for ${distinct.size} inputs`,
            ),
          )
        }
        const byKey = new Map<string, ResolvedFrame>()
        ;[...distinct.keys()].forEach((k, i) => {
          const r = resolved.frames[i]
          if (r) byKey.set(k, r)
        })

        // Output directory
        const dir =
          params.outDir ??
          path.join(
            params.bundlesRoot ?? path.join(process.env.HOME ?? "", ".kvwn", "bundles"),
            worker,
            new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19),
          )
        const writeError = (target: string) => (e: { message: string }) =>
          new BundleWriteError({ path: target, message: e.message })
        yield* fs
          .makeDirectory(path.join(dir, "source"), { recursive: true })
          .pipe(Effect.mapError(writeError(dir)))

        // Snippets + frame rewrite
        const snippetsWritten = new Set<string>()
        const resolvedFrames = [...byKey.values()].filter((r) => r.resolved).length
        const unresolvedFrames = distinct.size - resolvedFrames
        const rewriteFrame = (f: StackFrame) =>
          Effect.gen(function* () {
            const r = byKey.get(frameKey(f))
            if (!r?.resolved) return f
            let snippetPath: string | undefined
            if (r.snippet && r.file && r.line !== undefined) {
              snippetPath = snippetRelativePath(r.file, r.line)
              if (!snippetsWritten.has(snippetPath)) {
                const full = path.join(dir, snippetPath)
                yield* fs.makeDirectory(path.dirname(full), { recursive: true }).pipe(Effect.ignore)
                yield* fs
                  .writeFileString(
                    full,
                    `// ${r.localFile ?? r.file}:${r.line}${r.fn ? ` (${r.fn})` : ""}\n${r.snippet.render()}\n`,
                  )
                  .pipe(Effect.ignore)
                snippetsWritten.add(snippetPath)
              }
            }
            const { snippet: _s, localFile, ...rest } = r
            return {
              ...rest,
              ...(localFile ? { localFile } : {}),
              ...(snippetPath ? { snippetPath } : {}),
            }
          })
        const rewriteInvocation = (inv: Invocation) =>
          Effect.gen(function* () {
            const exceptions = []
            for (const ex of inv.exceptions) {
              const frames = []
              for (const f of ex.frames) frames.push(yield* rewriteFrame(f))
              exceptions.push({ ...ex, frames })
            }
            return { ...inv, exceptions }
          })
        const invocations = []
        for (const inv of page.invocations) invocations.push(yield* rewriteInvocation(inv))
        const groups = []
        for (const g of errorGroups) {
          groups.push({ ...g, sample: g.sample ? yield* rewriteInvocation(g.sample) : undefined })
        }

        const model: BundleModel = {
          worker,
          window: {
            from: new Date(params.from).toISOString(),
            to: new Date(params.to).toISOString(),
          },
          filters: {
            status: params.status,
            path: params.path,
            requestId: params.requestId,
            search: params.search,
          },
          settings,
          deployments,
          versions,
          errorGroups: groups,
          invocations,
          repo: resolved.repo,
          sourcemaps: resolved.source,
          warnings: page.warnings,
        }
        const checks = suggestChecks(model)

        const write = (name: string, content: string) =>
          fs
            .writeFileString(path.join(dir, name), content)
            .pipe(Effect.mapError(writeError(path.join(dir, name))))
        yield* write(
          "README.md",
          renderReadme(model, { checks, snippetCount: snippetsWritten.size }),
        )
        yield* write("worker.json", `${JSON.stringify({ name: worker, ...settings }, null, 2)}\n`)
        yield* write(
          "deploys.json",
          `${JSON.stringify(
            deployments.map((d) => ({
              ...d,
              versions: d.versions.map((v) => ({
                ...v,
                version: versions.find((x) => x.id === v.versionId),
              })),
            })),
            null,
            2,
          )}\n`,
        )
        yield* write(
          "errors.json",
          `${JSON.stringify(
            groups.map((g) => ({
              ...g,
              topFrame: topFrame(g.sample),
              sample: g.sample
                ? {
                    requestId: g.sample.requestId,
                    timestamp: g.sample.timestamp,
                    trigger: g.sample.trigger,
                    status: g.sample.status,
                    outcome: g.sample.outcome,
                  }
                : undefined,
            })),
            null,
            2,
          )}\n`,
        )
        yield* write(
          "invocations.jsonl",
          invocations.map((i) => JSON.stringify(i)).join("\n") + (invocations.length ? "\n" : ""),
        )
        yield* write(
          "repo.json",
          `${JSON.stringify(
            {
              localPath: resolved.localPath ?? null,
              branch: resolved.repo?.branch ?? null,
              head: resolved.repo?.head ?? null,
              dirty: resolved.repo?.dirty ?? null,
              sourcemaps: resolved.source,
              deployedVersion: deployments[0]?.versions[0]?.versionId ?? null,
              deployedCommitMatches: "unknown",
            },
            null,
            2,
          )}\n`,
        )

        return {
          dir,
          readmePath: path.join(dir, "README.md"),
          stats: {
            invocations: invocations.length,
            errorGroups: groups.length,
            resolvedFrames,
            unresolvedFrames,
            snippets: snippetsWritten.size,
          },
          checks,
        } satisfies BundleResult
      })

    return { build }
  }),
)
