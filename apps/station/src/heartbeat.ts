import type { SqlDatabase } from "./env.ts"

const cronGraceMs = 5 * 60_000

export async function recordHeartbeat(db: SqlDatabase, checkedAt: number) {
  await db.prepare(`
    INSERT INTO station_heartbeat (id, checked_at) VALUES (1, ?)
    ON CONFLICT (id) DO UPDATE SET checked_at = MAX(checked_at, excluded.checked_at)
  `).bind(checkedAt).run()
}

export async function readiness(db: SqlDatabase, now: number): Promise<Response> {
  const headers = { "content-type": "application/json", "cache-control": "no-store" }
  try {
    const row = await db.prepare("SELECT checked_at AS lastCheckAt FROM station_heartbeat WHERE id = 1")
      .first<{ lastCheckAt: number }>()
    const lastCheckAt = row?.lastCheckAt ?? null
    const ok = lastCheckAt !== null && lastCheckAt <= now && now - lastCheckAt <= cronGraceMs
    return new Response(JSON.stringify({ ok, lastCheckAt }), { status: ok ? 200 : 503, headers })
  } catch {
    return new Response(JSON.stringify({ ok: false, lastCheckAt: null }), { status: 503, headers })
  }
}
