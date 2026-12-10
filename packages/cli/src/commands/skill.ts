import { execFile } from "node:child_process"
import { mkdir, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { Console, Effect, Option } from "effect"
import { Command, Flag } from "effect/cli"
import { toJson } from "../output.ts"
import { root } from "../root.ts"
import { generateSkill, mainEntryFor } from "../skill/generate.ts"
import { VERSION } from "../version.ts"

const mainEntry = mainEntryFor(import.meta.url)

/** Run this same CLI with `--help` for a command and capture stdout. */
const helpViaChild = (args: ReadonlyArray<string>) =>
  new Promise<string>((resolve, reject) => {
    execFile(
      process.execPath,
      [mainEntry, ...args],
      { env: { ...process.env, NO_COLOR: "1" }, maxBuffer: 1024 * 1024 },
      (err, stdout, stderr) => (err ? reject(new Error(stderr || err.message)) : resolve(stdout)),
    )
  })

export const defaultSkillDirs = (home: string = homedir()) => [
  join(home, ".claude", "skills", "kvwn"),
  join(home, ".agents", "skills", "kvwn"),
]

const install = Command.make(
  "install",
  {
    dir: Flag.String("dir").pipe(
      Flag.withDescription(
        "Install into this directory only (default: ~/.claude/skills/kvwn and ~/.agents/skills/kvwn)",
      ),
      Flag.optional,
    ),
  },
  ({ dir }) =>
    Effect.gen(function* () {
      const { json } = yield* root
      const md = yield* Effect.promise(() => generateSkill(helpViaChild, { version: VERSION }))
      const dirs = Option.isSome(dir) ? [dir.value] : defaultSkillDirs()
      const written: Array<string> = []
      for (const d of dirs) {
        yield* Effect.promise(() => mkdir(d, { recursive: true }))
        const file = join(d, "SKILL.md")
        yield* Effect.promise(() => writeFile(file, md))
        written.push(file)
      }
      yield* Console.log(json ? toJson({ written }) : written.map((f) => `wrote ${f}`).join("\n"))
    }),
).pipe(
  Command.withDescription("Write the kvwn agent skill (SKILL.md) into the agent skill directories"),
)

const print = Command.make("print", {}, () =>
  Effect.gen(function* () {
    const md = yield* Effect.promise(() => generateSkill(helpViaChild, { version: VERSION }))
    yield* Console.log(md)
  }),
).pipe(Command.withDescription("Print the generated SKILL.md to stdout"))

export const skill = Command.make("skill", {}, () =>
  Effect.gen(function* () {
    yield* Console.log("usage: kvwn skill install [--dir <path>] | kvwn skill print")
  }),
).pipe(
  Command.withDescription("Agent skill: generate and install SKILL.md"),
  Command.withSubcommands([install, print]),
)
