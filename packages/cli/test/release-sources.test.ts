import { expect, it } from "vitest"
import { readReleaseChanges } from "../src/commands/release-sources.ts"

const now = Date.UTC(2026, 11, 9, 3, 15)
const completed = new Date(now - 60_000).toISOString()
const sha = "a".repeat(40)

it("imports only deployed revisions, keeping superseded deploys distinct from actual rollbacks", () => {
  const changes = readReleaseChanges({ deployments: [
        { id: "current", commitSha: sha, status: "active", deployedAt: completed },
        { id: "past", commitSha: "b".repeat(40), status: "rolled_back", historyStatus: "superseded", deployedAt: completed },
        { id: "failed", commitSha: sha, status: "failed", completedAt: completed },
        { id: "queued", commitSha: sha, status: "pending", completedAt: null },
        { id: "future", commitSha: sha, status: "active", deployedAt: "2040-01-01T00:00:00Z" },
      ] }, "forgegraph", now)
  expect(changes).toEqual([
    { externalId: "current", kind: "deploy", release: sha, occurredAt: now - 60_000 },
    { externalId: "past", kind: "deploy", release: "b".repeat(40), occurredAt: now - 60_000 },
  ])
})

it("imports only builds from the exact Preflight app, platform and lane", () => {
  const payload = { data: { releaseStatus: {
      app: { id: "pfapp_fixture" },
      latestBuilds: [
        { id: "pfbuild_ok", platform: "ios", profile: "internal", status: "completed", version: "1.2.3",
          buildNumber: "42", completedAt: completed },
        { id: "pfbuild_other_env", platform: "ios", profile: "beta", status: "uploaded", version: "1.2.3",
          buildNumber: "43", completedAt: completed },
        { id: "pfbuild_android", platform: "android", profile: "internal", status: "completed", version: "1.2.3",
          buildNumber: "44", completedAt: completed },
        { id: "pfbuild_failed", platform: "ios", profile: "internal", status: "failed", version: "1.2.3",
          buildNumber: "45", completedAt: completed },
      ],
      submissions: [
        { id: "pfsub_unlinked", status: "released", version: "1.2.3", submittedAt: completed },
        { id: "pfsub_ok", buildId: "pfbuild_ok", status: "released", version: "1.2.3", submittedAt: completed },
      ],
    } } }
  const target = { app: "pfapp_fixture", platform: "ios", profile: "internal", bundleId: "example.fixture" } as const
  expect(readReleaseChanges(payload, target, now)).toEqual([
    { externalId: "pfbuild_ok", kind: "build", release: "example.fixture@1.2.3+42", occurredAt: now - 60_000 },
    { externalId: "pfsub_ok", kind: "store", release: "example.fixture@1.2.3+42", occurredAt: now - 60_000 },
  ])
  expect(readReleaseChanges(payload, { ...target, includeStore: true }, now)).toContainEqual({
    externalId: "pfsub_unlinked", kind: "store", release: "example.fixture@1.2.3", occurredAt: now - 60_000,
  })
  expect(() => readReleaseChanges(payload, { ...target, app: "another-app" }, now)).toThrow("Invalid Preflight")
})
