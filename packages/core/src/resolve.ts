import { Effect } from "effect"
import { Workers } from "./cloudflare/workers.ts"
import { WorkerNotFound } from "./errors.ts"

/** Levenshtein distance; small inputs only (worker names). */
const distance = (a: string, b: string): number => {
  const prev: Array<number> = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0]!
    prev[0] = i
    for (let j = 1; j <= b.length; j++) {
      const tmp = prev[j]!
      prev[j] = Math.min(prev[j]! + 1, prev[j - 1]! + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1))
      diag = tmp
    }
  }
  return prev[b.length]!
}

/**
 * exact → unique prefix → unique substring (case-insensitive) → WorkerNotFound whose candidates
 * are every substring match, or the 5 closest names when nothing matched at all.
 */
export type Resolution =
  | { readonly _tag: "Success"; readonly name: string }
  | { readonly _tag: "Failure"; readonly error: WorkerNotFound }

const ok = (name: string): Resolution => ({ _tag: "Success", name })

export const resolveWorkerName = (input: string, names: ReadonlyArray<string>): Resolution => {
  const needle = input.trim().toLowerCase()
  if (names.includes(input)) return ok(input)
  const lower = names.map((n) => [n, n.toLowerCase()] as const)
  const exactCi = lower.filter(([, l]) => l === needle).map(([n]) => n)
  if (exactCi.length === 1) return ok(exactCi[0]!)
  const prefix = lower.filter(([, l]) => l.startsWith(needle)).map(([n]) => n)
  if (prefix.length === 1) return ok(prefix[0]!)
  const substring = lower.filter(([, l]) => l.includes(needle)).map(([n]) => n)
  if (substring.length === 1) return ok(substring[0]!)
  const candidates =
    substring.length > 0
      ? substring
      : [...names]
          .map((n) => [n, distance(needle, n.toLowerCase())] as const)
          .sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]))
          .slice(0, 5)
          .map(([n]) => n)
  return { _tag: "Failure", error: new WorkerNotFound({ name: input, candidates }) }
}

/**
 * Resolve a user-supplied name against the account's script list.
 *
 * When the client cannot produce a listing at all — an embedded transport that does not
 * implement it — the name is used verbatim rather than failing: everything downstream is
 * scoped to one worker anyway, and refusing here would block commands (live tail) that the
 * server can still serve.
 */
export const resolveWorker = (input: string) =>
  Effect.gen(function* () {
    const listed = yield* (yield* Workers).list.pipe(
      Effect.catchTag("CloudflareApiError", (e) =>
        e.status === 501 ? Effect.succeed(undefined) : Effect.fail(e),
      ),
    )
    if (listed === undefined) return input
    const r = resolveWorkerName(
      input,
      listed.map((w) => w.name),
    )
    if (r._tag === "Failure") return yield* r.error
    return r.name
  })
