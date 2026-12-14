// @vitest-environment node
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { sessionSkills } from './session-skills'

let root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'session-skills-'))
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

const line = (o: { actor: string; action: string; skill: string; ts: string; session: string }) =>
  JSON.stringify({ id: 'x', ts: o.ts, actor: o.actor, action: o.action, skill: o.skill, evidence: { session_id: o.session }, before: [], after: [] })
const writeIn = (sub: string, lines: string[]) => {
  const dir = join(root, sub, 'skills')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, '.curator_ledger.jsonl'), lines.join('\n'))
}
const write = (lines: string[]) => writeIn('', lines)

it('lists what the curator created or changed for that session, once per skill', async () => {
  write([
    line({ actor: 'curator', action: 'patch', skill: 'a', ts: '2026-12-11T10:00:00Z', session: 's1' }),
    line({ actor: 'curator', action: 'create', skill: 'b', ts: '2026-12-11T10:00:01Z', session: 's1' }),
    line({ actor: 'curator', action: 'write_file', skill: 'b', ts: '2026-12-11T10:00:02Z', session: 's1' }),
    line({ actor: 'agent', action: 'create', skill: 'c', ts: '2026-12-11T10:00:03Z', session: 's1' }),
    line({ actor: 'curator', action: 'archive', skill: 'd', ts: '2026-12-11T10:00:04Z', session: 's1' }),
    line({ actor: 'curator', action: 'patch', skill: 'e', ts: '2026-12-11T10:00:05Z', session: 's2' })
  ])
  expect(await sessionSkills(root, 'default', 's1')).toEqual([
    { name: 'a', created: false, at: Date.parse('2026-12-11T10:00:00Z') },
    { name: 'b', created: true, at: Date.parse('2026-12-11T10:00:02Z') }
  ])
})
it('a missing, broken or half-written ledger gives an empty list', async () => {
  expect(await sessionSkills(root, 'default', 's1')).toEqual([])
  write(['not json s1', 'null', '{"actor":"curator","skill":"a","evidence":{"session_id":"s1"'])
  expect(await sessionSkills(root, 'default', 's1')).toEqual([])
})
it('reads the named profile and refuses a path as profile', async () => {
  writeIn('profiles/nim', [line({ actor: 'curator', action: 'patch', skill: 'n', ts: '2026-12-11T10:00:00Z', session: 's1' })])
  expect(await sessionSkills(root, 'nim', 's1')).toHaveLength(1)
  expect(await sessionSkills(root, 'x/../nim', 's1')).toEqual([])
  expect(await sessionSkills(root, 'nim', '')).toEqual([])
})
