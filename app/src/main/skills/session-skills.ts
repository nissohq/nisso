import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { SessionSkill } from '../../shared/chat'

const PROFILE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const CHANGED = new Set(['create', 'patch', 'edit', 'write_file', 'remove_file'])

/**
 * Skills the engine's background review (the ledger's `curator`) created or changed after a turn of this
 * conversation. What the bot changed itself (`agent`) is already in the transcript. No ledger, no skills.
 */
export async function sessionSkills(root: string, profile: string, sessionId: string): Promise<SessionSkill[]> {
  if (!sessionId || !PROFILE.test(profile) || profile.includes('..')) return []
  const dir = profile === 'default' ? root : join(root, 'profiles', profile)
  const text = await readFile(join(dir, 'skills', '.curator_ledger.jsonl'), 'utf8').catch(() => '')
  const out = new Map<string, SessionSkill>()
  for (const line of text.split('\n')) {
    if (!line.includes(sessionId)) continue
    let e: any
    try {
      e = JSON.parse(line)
    } catch {
      continue // a half-written or broken line
    }
    if (e?.evidence?.session_id !== sessionId || e.actor !== 'curator' || !CHANGED.has(e.action)) continue
    const at = Date.parse(e.ts)
    if (typeof e.skill !== 'string' || !e.skill || Number.isNaN(at)) continue
    const prev = out.get(e.skill)
    out.set(e.skill, { name: e.skill, created: e.action === 'create' || !!prev?.created, at: Math.max(at, prev?.at ?? 0) })
  }
  return [...out.values()]
}
