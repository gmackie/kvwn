import type { Runbook } from "./api-types.ts"
import type { SqlDatabase } from "./env.ts"

const fields = "app_slug AS app, environment, instructions, updated_by AS updatedBy, updated_at AS updatedAt"

export function getRunbook(db: SqlDatabase, app: string, environment: string) {
  return db.prepare(`SELECT ${fields} FROM runbooks WHERE app_slug = ? AND environment = ?`)
    .bind(app, environment).first<Runbook>()
}

export function setRunbook(db: SqlDatabase, runbook: Runbook) {
  return db.prepare(`
    INSERT INTO runbooks (app_slug, environment, instructions, updated_by, updated_at)
    SELECT ?, ?, ?, ?, ? FROM app_environments WHERE app_slug = ? AND environment = ?
    ON CONFLICT (app_slug, environment) DO UPDATE SET
      instructions = excluded.instructions, updated_by = excluded.updated_by, updated_at = excluded.updated_at
    RETURNING ${fields}
  `).bind(
    runbook.app, runbook.environment, runbook.instructions, runbook.updatedBy, runbook.updatedAt,
    runbook.app, runbook.environment,
  ).first<Runbook>()
}
