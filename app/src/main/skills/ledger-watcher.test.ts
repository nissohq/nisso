// @vitest-environment node
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { groupInbox } from '../../shared/inbox'
import { reasonOf } from '../../shared/inboxText'
import { InboxStore } from '../inbox/store'
import { StateFile } from '../state-file'
import { LedgerWatcher } from './ledger-watcher'

const NOW = 1_800_000_000
let root: string
let userData: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ledger-home-'))
  userData = mkdtempSync(join(tmpdir(), 'ledger-ud-'))
})
afterEach(() => {
  rmSync(root, { recursive: true, force: true })
  rmSync(userData, { recursive: true, force: true })
})

const ledgerPath = (profile: string) => join(profile === 'default' ? root : join(root, 'profiles', profile), 'skills', '.curator_ledger.jsonl')
function line(skill: string, action: string, ageS = 5, actor = 'agent', session = ''): string {
  return JSON.stringify({ id: Math.random().toString(16).slice(2, 14), ts: new Date((NOW - ageS) * 1000).toISOString(), actor, action, skill, evidence: session ? { session_id: session } : {} }) + '\n'
}
function append(profile: string, text: string): void {
  mkdirSync(join(ledgerPath(profile), '..'), { recursive: true })
  appendFileSync(ledgerPath(profile), text)
}
const mk = () => {
  const store = new InboxStore(new StateFile(join(userData, 'state.json')), () => NOW)
  const w = new LedgerWatcher({ root, store, now: () => NOW, watch: false })
  return { store, w }
}

describe('LedgerWatcher', () => {
  it('ignores the curator, write_file and remove_file; only an agent create/patch counts', async () => {
    const { store, w } = mk()
    await w.pollOnce()
    append('mira', line('c1', 'patch', 5, 'curator') + line('c2', 'create', 5, 'curator') + line('w', 'write_file') + line('r', 'remove_file'))
    await w.pollOnce()
    expect(store.items()).toEqual([])
  })

  it('a skill already shown in the chat (session match) makes no item', async () => {
    const store = new InboxStore(new StateFile(join(userData, 'state.json')), () => NOW)
    const w = new LedgerWatcher({ root, store, now: () => NOW, watch: false, isChatSession: (id) => id === 'chat-1' })
    await w.pollOnce()
    append('mira', line('x', 'create', 5, 'agent', 'chat-1') + line('y', 'create', 5, 'agent', 'cron_1'))
    await w.pollOnce()
    expect(store.items().map((i) => i.title)).toEqual(['y'])
  })

  it('an item marked read does not come back on a later patch the same day', async () => {
    const { store, w } = mk()
    await w.pollOnce()
    append('mira', line('s', 'create'))
    await w.pollOnce()
    store.dismiss(store.items()[0].key)
    append('mira', line('s', 'patch'))
    const again = await w.pollOnce()
    expect(again).toEqual([])
    expect(store.items()).toEqual([])
  })

  it('start does not bring in old entries', async () => {
    append('mira', line('old-skill', 'create', 3600) + line('old2', 'patch', 7200))
    const { store, w } = mk()
    expect(await w.pollOnce()).toEqual([])
    expect(store.items()).toEqual([])
  })

  it('a new create line becomes one skill item (info, not a to-do)', async () => {
    append('mira', line('old', 'create'))
    const { store, w } = mk()
    await w.pollOnce()
    append('mira', line('julia-grafika', 'create'))
    const added = await w.pollOnce()
    expect(added).toHaveLength(1)
    const [item] = store.items()
    expect(item).toMatchObject({ key: 'skill:mira:julia-grafika:2027-01-15', kind: 'skill', who: 'mira', title: 'julia-grafika', skill: { name: 'julia-grafika', action: 'created' } })
    expect(reasonOf(item)).toBe('Learned a new skill')
    const g = groupInbox(store.items(), NOW)
    expect(g.todo).toHaveLength(0)
    expect(g.info.map((i) => i.key)).toEqual(['skill:mira:julia-grafika:2027-01-15'])
  })

  it('the same skill changed several times is one item', async () => {
    const { store, w } = mk()
    await w.pollOnce()
    append('nim', line('seo', 'create') + line('seo', 'patch') + line('seo', 'write_file'))
    await w.pollOnce()
    append('nim', line('seo', 'patch'))
    const again = await w.pollOnce()
    expect(store.items().filter((i) => i.kind === 'skill')).toHaveLength(1)
    expect(store.items()[0].skill?.action).toBe('created')
    expect(again).toEqual([])
  })

  it('a patch alone is an update; deletes and junk are ignored', async () => {
    const { store, w } = mk()
    await w.pollOnce()
    append('default', line('a', 'patch') + line('b', 'delete') + 'not json\n' + '{"skill": 5}\n')
    await w.pollOnce()
    expect(store.items().map((i) => [i.key, i.skill?.action])).toEqual([['skill:default:a:2027-01-15', 'updated']])
  })

  it('a half-written last line waits for its newline', async () => {
    const { store, w } = mk()
    await w.pollOnce()
    const l = line('half', 'create')
    append('mira', l.slice(0, 20))
    await w.pollOnce()
    expect(store.items()).toEqual([])
    append('mira', l.slice(20))
    await w.pollOnce()
    expect(store.items()).toHaveLength(1)
  })

  it('the cursor survives a restart: no replay, no loss', async () => {
    append('mira', '')
    const a = mk()
    await a.w.pollOnce()
    append('mira', line('one', 'create'))
    await a.w.pollOnce()
    append('mira', line('two', 'create'))
    const b = mk()
    const added = await b.w.pollOnce()
    expect(added.map((i) => i.key)).toEqual(['skill:mira:two:2027-01-15'])
  })

  it('catch-up after the app was closed skips entries older than a day', async () => {
    append('mira', '')
    const a = mk()
    await a.w.pollOnce()
    append('mira', line('stale', 'create', 3 * 86400) + line('fresh', 'create', 60))
    const added = await mk().w.pollOnce()
    expect(added.map((i) => i.key)).toEqual(['skill:mira:fresh:2027-01-15'])
  })

  it('a truncated ledger does not flood', async () => {
    const { store, w } = mk()
    append('mira', line('x', 'create') + line('y', 'create'))
    await w.pollOnce()
    writeFileSync(ledgerPath('mira'), line('z', 'create'))
    expect(await w.pollOnce()).toEqual([])
    expect(store.items()).toEqual([])
  })

  it('a profile whose ledger is born after start reports from its first line', async () => {
    const { store, w } = mk()
    await w.pollOnce()
    append('newbie', line('first', 'create'))
    await w.pollOnce()
    expect(store.items().map((i) => i.key)).toEqual(['skill:newbie:first:2027-01-15'])
  })
})

describe('LedgerWatcher and shares', () => {
  it('does not read a share ledger, still reads share-anna', async () => {
    const { store, w } = mk()
    await w.pollOnce()
    for (const p of ['share-0123456789abcdef', 'share-anna']) append(p, line('s-' + p.length, 'create'))
    await w.pollOnce()
    expect(JSON.stringify(store.items())).toContain('share-anna')
    expect(JSON.stringify(store.items())).not.toContain('share-0123456789abcdef')
  })
})
