#!/usr/bin/env node
// Picks a runtime so `kvwn` just works wherever it is invoked from.
//
//   published install  -> dist exists      -> import it (Node or Bun, no difference)
//   source checkout    -> launched by Bun  -> import the sources (Bun runs TypeScript and JSX)
//   source checkout    -> launched by Node -> re-exec under Bun if it is on PATH, because the
//                         monitor UI is JSX and Node cannot load it; otherwise run the sources
//                         under Node, where everything except the monitor works.
import { spawnSync } from "node:child_process"
import { existsSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const here = dirname(fileURLToPath(import.meta.url))
const self = fileURLToPath(import.meta.url)
const dist = join(here, "../dist/main.js")
const src = join(here, "../src/main.ts")

const isBun = typeof globalThis.Bun !== "undefined"

if (existsSync(dist)) {
  await import(dist)
} else if (isBun || process.env.KVWN_NO_BUN) {
  await import(src)
} else {
  // Re-exec under Bun. `spawnSync` with inherited stdio hands the terminal straight over, which is
  // what an interactive UI needs; the exit code and signal come back so scripts see the truth.
  const result = spawnSync("bun", [self, ...process.argv.slice(2)], { stdio: "inherit" })
  if (result.error && result.error.code === "ENOENT") {
    // No Bun on PATH: run under Node. The monitor itself explains what it needs.
    await import(src)
  } else {
    if (result.signal) process.kill(process.pid, result.signal)
    process.exit(result.status ?? 1)
  }
}
