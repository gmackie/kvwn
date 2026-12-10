import { describe, expect, it } from "vitest"
import { catalogueActions, readCatalogue } from "../src/commands/catalogue-import.ts"

describe("catalogue import", () => {
  it("moves an existing service and provisions only its missing staging key", () => {
    const manifest = readCatalogue(
      JSON.stringify({
        apps: [
          {
            slug: "one-app",
            services: [{ slug: "existing-worker", environments: ["production", "staging"] }],
          },
        ],
        unmatched: ["unowned Worker"],
      }),
    )
    const existing = {
      id: 10,
      slug: "existing-worker",
      name: "Existing",
      platform: "cloudflare",
      environments: [
        {
          environment: "production",
          activeKeys: 1,
          eventsPerDay: 5000,
          acceptedToday: 0,
          lastReportHour: null,
          pausedUntil: null,
        },
      ],
    }
    expect(
      catalogueActions(manifest, [
        {
          slug: "existing-worker",
          name: "Existing",
          environments: ["production"],
          services: [existing],
        },
      ]),
    ).toMatchObject([
      { action: "create-app", slug: "one-app" },
      { action: "attach-service", app: "one-app", projectId: 10 },
      { action: "create-key", service: "existing-worker", environment: "staging" },
    ])
    expect(
      catalogueActions(manifest, [
        {
          slug: "one-app",
          name: "One App",
          environments: ["production", "staging"],
          services: [
            {
              ...existing,
              environments: [
                ...existing.environments,
                { ...existing.environments[0]!, environment: "staging" },
              ],
            },
          ],
        },
      ]),
    ).toEqual([])
  })

  it("rejects a manifest that assigns the same service to two apps", () => {
    expect(() =>
      readCatalogue(
        JSON.stringify({
          apps: [
            { slug: "first", services: [{ slug: "shared-worker" }] },
            { slug: "second", services: [{ slug: "shared-worker" }] },
          ],
        }),
      ),
    ).toThrow("shared-worker appears more than once")
  })
})
