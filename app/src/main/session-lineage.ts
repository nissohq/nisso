import type { EngineHttp } from './engine-api/http'

type Get = Pick<EngineHttp, 'get'>['get']

interface Row {
  id?: string
  parent_session_id?: string | null
  end_reason?: string | null
  _branched_from?: unknown
}

/** Compression chains are short; the cap only stops a corrupt parent cycle. */
const MAX_HOPS = 50

/**
 * Every stored id of the conversation `sessionId` belongs to. When the context fills, the engine compresses
 * and continues under a NEW id (`parent_session_id` = the previous one, which ends with
 * `end_reason='compression'`); kanban cards keep the id that was current when they were made.
 *
 * Up: parent links while the parent ended by compression (a branch / reset child is a separate
 * conversation, so the walk stops there). Down: the gateway's id search returns the live tip of the
 * chain; it is accepted only if walking up from it reaches `sessionId`. Any failure keeps what is known,
 * at least `[sessionId]`.
 */
export async function sessionLineage(get: Get, sessionId: string, profile: string): Promise<string[]> {
  const rows = new Map<string, Row | null>()
  const row = async (id: string): Promise<Row | null> => {
    if (!rows.has(id)) {
      const r = await get<Row>(`/api/sessions/${encodeURIComponent(id)}`, { profile }).catch(() => null)
      rows.set(id, r && typeof r === 'object' ? r : null)
    }
    return rows.get(id) ?? null
  }
  const up = async (id: string): Promise<string[]> => {
    const chain = [id]
    let cur = id
    for (let i = 0; i < MAX_HOPS; i++) {
      const r = await row(cur)
      const parent = typeof r?.parent_session_id === 'string' ? r.parent_session_id : ''
      if (!parent || r?._branched_from || chain.includes(parent)) break
      if ((await row(parent))?.end_reason !== 'compression') break
      chain.push(parent)
      cur = parent
    }
    return chain
  }

  const ids = new Set(await up(sessionId))
  // Only a session that was itself compressed has a newer continuation.
  if ((await row(sessionId))?.end_reason === 'compression') {
    const found = await get<{ results?: { session_id?: unknown }[] }>('/api/sessions/search', { q: sessionId, limit: 5, profile }).catch(() => null)
    for (const r of found?.results ?? []) {
      const tip = typeof r?.session_id === 'string' ? r.session_id : ''
      if (!tip || ids.has(tip)) continue
      const chain = await up(tip)
      if (!chain.includes(sessionId)) continue
      for (const id of chain) ids.add(id)
      break
    }
  }
  return [...ids]
}
