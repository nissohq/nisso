// @vitest-environment node
import fs from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { countAll, fileCounterSources } from './counters'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

function fakeHome(): string {
  const home = fs.mkdtempSync(join(os.tmpdir(), 'counters-'))
  dirs.push(home)
  const skill = (p: string) => {
    fs.mkdirSync(join(home, p), { recursive: true })
    fs.writeFileSync(join(home, p, 'SKILL.md'), '# s')
  }
  skill('skills/a')
  skill('skills/b/nested')
  fs.mkdirSync(join(home, 'profiles', 'nim'), { recursive: true })
  fs.mkdirSync(join(home, 'profiles', 'tess'), { recursive: true })
  skill('profiles/nim/skills/c')
  fs.writeFileSync(join(home, 'skills', 'README.md'), 'not a skill')
  return home
}

function fakeHttp(): Parameters<typeof countAll>[0]['http'] {
  const routes: Record<string, unknown> = {
    '/api/sessions': { sessions: [{ id: '1', title: null, preview: null, last_active: 1, source: 'cli' }, { id: '2', title: null, preview: null, last_active: 2, source: 'cli' }] },
    '/api/cron/jobs': [{ id: 'j1' }, { id: 'j2' }, { id: 'j3' }],
    '/api/plugins/kanban/boards': { boards: [{ slug: 'main' }, { slug: 'side' }] }
  }
  return {
    getBinary: async () => {
      throw new Error('unused')
    },
    get: async <T>(path: string, q?: Record<string, unknown>): Promise<T> => {
      if (path.endsWith('/board')) {
        const n = q?.board === 'main' ? 3 : 1
        return { columns: [{ name: 'todo', tasks: Array.from({ length: n }, (_, i) => ({ id: `t${i}` })) }] } as T
      }
      const hit = Object.entries(routes).find(([k]) => path === k || path.endsWith(k))
      if (!hit) throw new Error(`unexpected ${path}`)
      return hit[1] as T
    }
  } as unknown as Parameters<typeof countAll>[0]['http']
}

describe('countAll', () => {
  it('countAll against fakes', async () => {
    const counts = await countAll({
      http: fakeHttp(),
      hindsight: { bankIds: async () => ['b1', 'b2'], count: async (b) => (b === 'b1' ? 10 : 4) },
      inbox: { items: () => [1, 2] },
      home: fakeHome()
    })
    expect(counts).toEqual({
      profiles: 3,
      skills: 3,
      sessions: 2,
      cronJobs: 3,
      kanbanCards: 4,
      inboxItems: 2,
      'memories:b1': 10,
      'memories:b2': 4
    })
  })
})

describe('countAll with Nisso memory (Task 31)', () => {
  it('counters include nisso memories, one per profile that has a database', async () => {
    const home = fakeHome()
    for (const h of [home, join(home, 'profiles', 'nim')]) {
      fs.mkdirSync(join(h, 'nisso_memory'), { recursive: true })
      fs.writeFileSync(join(h, 'nisso_memory', 'memory.db'), '')
    }
    const seen: string[] = []
    const counts = await countAll({
      http: fakeHttp(),
      hindsight: { bankIds: async () => [], count: async () => 0 },
      inbox: { items: () => [] },
      home,
      nisso: { count: async (h) => (seen.push(h), h === home ? 7 : 2) }
    })
    expect(counts).toMatchObject({ 'memories:nisso:default': 7, 'memories:nisso:nim': 2 })
    expect(counts).not.toHaveProperty('memories:nisso:tess')
    expect(seen).toEqual([home, join(home, 'profiles', 'nim')])
  })
})

describe('fileCounterSources (I5)', () => {
  it('counts the inbox from the file on disk and never writes it', () => {
    const ud = fs.mkdtempSync(join(os.tmpdir(), 'counters-files-'))
    dirs.push(ud)
    const state = JSON.stringify({ v: 2, items: [{ key: 'a', at: 1 }, { key: 'b', at: 2 }], dismissed: [], answered: { old: 1 } })
    fs.writeFileSync(join(ud, 'state.json'), state)
    const src = fileCounterSources(ud)
    expect(src.inbox.items()).toHaveLength(2)
    expect(fs.readFileSync(join(ud, 'state.json'), 'utf8')).toBe(state)
    // Rewritten files (a restore) are what the next count sees.
    fs.writeFileSync(join(ud, 'state.json'), JSON.stringify({ v: 2, items: [], dismissed: [] }))
    expect(src.inbox.items()).toHaveLength(0)
  })
})
