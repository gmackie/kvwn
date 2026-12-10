import { execFile } from "node:child_process"
import { Effect } from "effect"

export interface RepoInfo {
  readonly path: string
  readonly branch: string
  readonly head: string
  readonly dirty: boolean
}

const git = (cwd: string, args: ReadonlyArray<string>) =>
  Effect.callback<string | undefined>((resume) => {
    execFile("git", [...args], { cwd }, (err, stdout) =>
      resume(Effect.succeed(err ? undefined : stdout.trim())),
    )
  })

/** Branch, HEAD sha and dirty flag for a checkout; `undefined` when not a git repo. */
export const repoInfo = (path: string): Effect.Effect<RepoInfo | undefined> =>
  Effect.gen(function* () {
    const head = yield* git(path, ["rev-parse", "HEAD"])
    if (!head) return undefined
    const branch = (yield* git(path, ["rev-parse", "--abbrev-ref", "HEAD"])) ?? "HEAD"
    const status = (yield* git(path, ["status", "--porcelain"])) ?? ""
    return { path, branch, head, dirty: status.length > 0 }
  })
