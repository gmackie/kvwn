import { readFileSync, readdirSync } from "node:fs"
import { DatabaseSync } from "node:sqlite"
import { describe, expect, it } from "vitest"

const migrations = new URL("../migrations/", import.meta.url)

describe("the catalogue migration", () => {
  it("upgrades the existing schema and keeps the production project, DSN and counters", () => {
    using db = new DatabaseSync(":memory:")
    const files = readdirSync(migrations).sort()
    const apply = (file: string) => db.exec(readFileSync(new URL(file, migrations), "utf8"))
    files.slice(0, 2).forEach(apply)
    db.exec(`
      INSERT INTO projects (id, slug, name, created_at, events_per_day, paused_until)
      VALUES (27, 'existing-service', 'Existing service', 0, 3, 86400000);
      INSERT INTO project_keys (public_key, project_id, created_at)
      VALUES ('old-public-key', 27, 0);
      INSERT INTO usage_hourly (project_id, hour, category, outcome, quantity)
      VALUES (27, 0, 'error', 'accepted', 3);
      INSERT INTO issues (project_id, id, title, type, value, level, platform, first_seen, last_seen, events)
      VALUES (27, 'one', 'Existing error', 'Error', 'Existing error', 'error', 'node', 10, 20, 3);
    `)
    files.slice(2).forEach(apply)

    expect(
      db
        .prepare(`
        SELECT p.id, p.app_slug, p.paused_until, k.public_key, k.environment, u.quantity
        FROM projects p JOIN dsn_keys k ON k.project_id = p.id
        JOIN usage_by_environment u ON u.project_id = p.id AND u.environment = k.environment
      `)
        .get(),
    ).toEqual({
      id: 27,
      app_slug: "existing-service",
      paused_until: 86400000,
      public_key: "old-public-key",
      environment: "production",
      quantity: 3,
    })

    // The deployed Worker may still be running while the migration is applied.
    db.exec(`
      INSERT INTO projects (id, slug, name, created_at) VALUES (28, 'old-writer', 'Old writer', 0);
      INSERT INTO project_keys (public_key, project_id, created_at) VALUES ('new-public-key', 28, 0);
      UPDATE issues SET last_seen = 30, events = events + 1 WHERE project_id = 27 AND id = 'one';
    `)
    expect(
      db
        .prepare(`
        SELECT p.app_slug, e.environment FROM projects p
        JOIN project_environments e ON e.project_id = p.id WHERE p.id = 28
      `)
        .get(),
    ).toEqual({ app_slug: "old-writer", environment: "production" })
    expect(
      db
        .prepare(
          "SELECT environment, first_seen, last_seen, events FROM issue_environments WHERE project_id = 27",
        )
        .get(),
    ).toEqual({ environment: "production", first_seen: 10, last_seen: 30, events: 4 })
  })
})
