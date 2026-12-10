import { defineConfig } from "vitest/config"

export default defineConfig({
  test: {
    include: ["packages/*/test/**/*.test.{ts,tsx}", "apps/*/test/**/*.test.{ts,tsx}"],
    // OpenTUI's native library needs Bun; its component tests run under `bun test` (root
    // `test:tui`), everything else here under Node.
    exclude: ["**/node_modules/**", "**/dist/**", "packages/tui/test/tui/**"],
    passWithNoTests: true,
  },
})
