// @vitest-environment node
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { machineId } from '../../core/homebase/machine-id'
import { writeHomeState } from '../../core/homebase/state'
import type { SecretBox } from '../../core/host'
import { openDocStore } from '../../core/sync/doc-store'
import { sha256 } from '../../core/sync/docs'
import { writeClientPair } from '../../core/sync/pair'
import type { Engine } from '../engine/types'
import type { EngineHttp } from '../engine-api/http'
import type { Importer } from '../importer/wiring'
import { ProjectStore } from '../projects/store'
import { StateFile } from '../state-file'
import { macSync } from './wiring'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})
const tmp = () => {
  const d = fs.mkdtempSync(join(os.tmpdir(), 'mac-sync-'))
  dirs.push(d)
  return d
}

it('holds up the files and the memories while an import runs, says so, and tells the import which bots were renamed or deleted', async () => {
  const userData = tmp()
  const home = tmp()
  for (const b of ['kuto', 'regi']) {
    fs.mkdirSync(join(home, 'profiles', b), { recursive: true })
    fs.writeFileSync(join(home, 'profiles', b, 'SOUL.md'), b)
  }
  const box: SecretBox = { seal: (s: string) => Buffer.from(s), open: (b: Buffer) => b.toString() } as SecretBox
  const self = machineId(userData)
  const VPS = 'vps-1'
  writeClientPair(userData, box, { token: 't', key: randomBytes(32).toString('base64'), hubUrl: 'https://vps.example', hubId: VPS })
  writeHomeState(join(userData, 'homebase'), { mode: 'shared', homeId: 'h', generation: 1, home: self, since: 0, peers: [{ id: VPS, kind: 'vps', name: 'VPS', transport: 'https', url: 'https://vps.example' }] })

  const asked: string[] = []
  const store = openDocStore(tmp())
  const answer = (path: string, since: number, body: Parameters<typeof store.push>[2]): Record<string, unknown> => {
    if (path === '/api/sync/hello') return { version: null, skew: null, hub: VPS }
    if (path === '/api/sync/gateway') return { owners: [] }
    if (path === '/api/sync/active') return { active: { machine: self, epoch: 1 } }
    if (path === '/api/sync/changes') return { ...store.changes(since) }
    if (path === '/api/sync/mcp') return { places: [] }
    if (path === '/api/sync/push') return { result: store.push(self, Date.now(), body) }
    return { changes: [], seq: 0, backend: null, files: [], items: [] }
  }
  const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const { pathname, searchParams } = new URL(String(url))
    asked.push(pathname)
    return new Response(JSON.stringify({ time: Date.now(), ...answer(pathname, Number(searchParams.get('since')), init?.body ? JSON.parse(String(init.body)).files : []) }), { status: 200 })
  }) as typeof globalThis.fetch

  const engine = {
    home: () => home,
    cli: async (args: string[]) => {
      if (args[1] === 'rename') fs.renameSync(join(home, 'profiles', args[2]), join(home, 'profiles', args[3]))
      return { code: 0 }
    }
  } as unknown as Engine
  const http = { get: async () => ({ platforms: [] }), send: async () => ({}) } as unknown as EngineHttp
  const projects = new ProjectStore(new StateFile(join(userData, 'nisso-projects.json')))
  const project = projects.create({ name: 'Webshop' }, null)
  let isImporting = true
  const map = { rename: vi.fn(), remove: vi.fn() }
  const prefs = { botRenamed: vi.fn(), botDeleted: vi.fn() }
  const run = { betweenRuns: async (fn: () => Promise<unknown>) => (isImporting ? null : fn()) }
  let answers: boolean | null = true
  const questions = { get: () => answers, set: (on: boolean) => void (answers = on) }
  const m = macSync({ prefs, questions, kanban: { get: () => null, set: () => undefined }, userData, box, http, engine, fetch, certNotAfter: async () => null, inbox: { items: () => [], upsertExternal: () => true, resolve: () => undefined }, projects, importer: { run, map } as unknown as Pick<Importer, 'run' | 'map'> })!

  await m.poke()
  expect(asked).toContain('/api/sync/hello')
  expect(asked.filter((p) => /changes|push|mem/.test(p))).toEqual([])
  expect(m.status()).toMatchObject({ configSync: false, importing: true })

  isImporting = false
  await m.poke()
  expect(asked).toContain('/api/sync/push')
  expect(asked.some((p) => p.startsWith('/api/sync/mem/'))).toBe(true)
  expect(m.status()).toMatchObject({ configSync: true, importing: false })

  expect(store.doc(`bot/default/projects/${project.id}.json`)?.content.toString()).toContain('Webshop')
  const switched = 'bot/default/projects/questions.json'
  expect(store.doc(switched)?.content.toString()).toBe('{"enabled":true}')
  store.push(VPS, Date.now(), [{ path: switched, baseRev: 1, sha256: sha256('{"enabled":false}'), content: Buffer.from('{"enabled":false}').toString('base64') }])
  store.push(VPS, Date.now(), [], [{ kind: 'rename', profile: 'kuto', to: 'kutato' }, { kind: 'delbot', profile: 'regi' }])
  await m.poke()
  store.close()
  expect(answers).toBe(false)
  expect(fs.readdirSync(join(home, 'profiles')).filter((n) => !n.startsWith('.'))).toEqual(['kutato'])
  expect(map.rename.mock.calls).toEqual([['kuto', 'kutato']])
  expect(map.remove.mock.calls).toEqual([['regi']])
  expect(prefs.botRenamed.mock.calls).toEqual([['kuto', 'kutato']])
  expect(prefs.botDeleted.mock.calls).toEqual([['regi']])
})
