import { execFileSync } from "node:child_process"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { generateSkill, mainEntryFor, SKILL_COMMANDS } from "../src/skill/generate.ts"

const fakeHelp = async (args: ReadonlyArray<string>) =>
  `DESCRIPTION\n  fake ${args.join(" ")}\n\nFLAGS\n  --since string   window\n`

describe("generateSkill", () => {
  it("produces frontmatter, the diagnosis loop, exit codes, and one help block per command", async () => {
    const md = await generateSkill(fakeHelp, { version: "9.9.9" })
    expect(md.startsWith("---\nname: kvwn\n")).toBe(true)
    expect(md).toContain("description:")
    expect(md).toContain("## Diagnosis loop")
    expect(md).toContain("kvwn errors")
    expect(md).toContain("kvwn deploys")
    expect(md).toContain("kvwn bundle")
    expect(md).toContain("README.md")
    expect(md).toContain("## Exit codes")
    expect(md).toContain("| 2 |")
    for (const cmd of SKILL_COMMANDS) expect(md).toContain(`### \`kvwn ${cmd}\``)
    expect(md).toContain("fake logs --help")
    expect(md).toContain("kvwn 9.9.9")
  })

  it("documents the same flags the real CLI reports for logs", async () => {
    const main = join(import.meta.dirname, "../src/main.ts")
    const realHelp = async (args: ReadonlyArray<string>) =>
      execFileSync("node", [main, ...args], {
        encoding: "utf8",
        env: { ...process.env, NO_COLOR: "1" },
      })
    const md = await generateSkill(realHelp, { version: "0.0.0" })
    const logsHelp = await realHelp(["logs", "--help"])
    const flags = [...new Set(logsHelp.match(/--[a-z-]+/g) ?? [])].filter(
      (f) => !["--help", "--version", "--wizard", "--completions", "--log-level"].includes(f),
    )
    expect(flags.length).toBeGreaterThan(5)
    for (const f of flags) expect(md, f).toContain(f)
  }, 60_000)
})

describe("mainEntryFor", () => {
  it("points at main.ts next to the sources and main.js next to the built output", () => {
    expect(mainEntryFor("file:///x/packages/cli/src/commands/skill.ts")).toBe(
      "/x/packages/cli/src/main.ts",
    )
    expect(mainEntryFor("file:///x/packages/cli/dist/commands/skill.js")).toBe(
      "/x/packages/cli/dist/main.js",
    )
  })
})
