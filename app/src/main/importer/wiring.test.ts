// @vitest-environment node
import fs from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ImportChoice, ImportSource } from '../../shared/importer'
import { machineId } from '../../core/homebase/machine-id'
import { writeHomeState } from '../../core/homebase/state'
import { isolateHome, tempUserData } from '../engine/fixtures'
import { resetCurrentEngineForTests } from '../engine/current'
import { builtinLayout } from '../engine/paths'
import { defaultEngineState, writeEngineState } from '../engine/state'
import type { Engine } from '../engine/types'
import { freezeStateFiles, StateFile } from '../state-file'
import { newJournal } from './journal'
import { createImporter, type Importer, type ImporterOptions } from './wiring'

let userData: string
let source: ImportSource
let pid: number | null
let onServe: () => void
let conflict: boolean
const made: Importer[] = []
const saveSoul = vi.fn(async () => undefined)

const serve = (next: number | null) => {
  pid = next
  onServe()
}
function create(o: Partial<ImporterOptions> = {}): Importer {
  const engine = {
    mode: 'builtin',
    home: () => builtinLayout(userData).home,
    servePid: () => pid,
    onServe: (cb: () => void) => ((onServe = cb), () => undefined),
    hindsight: async (bot: string) => ({ apiUrl: 'http://127.0.0.1:4', bankId: `bank-${bot}` })
  } as unknown as Engine
  const importer = createImporter({
    ...{ userData, scriptDir: '/nowhere', engine, conflict: () => conflict, backend: async () => 'none' },
    ...({ http: {}, cron: {}, admin: { saveSoul }, createBot: vi.fn(), appMcp: {} } as unknown as Pick<ImporterOptions, 'http' | 'cron' | 'admin' | 'createBot' | 'appMcp'>),
    ...o
  })
  made.push(importer)
  return importer
}
/** The journal of a run that a quit cut off. */
const cutOff = () => {
  const choice = { source, agents: [], keys: false } as ImportChoice
  new StateFile(join(userData, 'import-run.json')).write(newJournal(choice, [], {}, 1))
}

beforeEach(() => {
  const home = isolateHome()
  resetCurrentEngineForTests()
  userData = tempUserData()
  source = { kind: 'hermes', path: join(home, '.hermes') }
  fs.mkdirSync(source.path)
  fs.writeFileSync(join(source.path, 'state.db'), '')
  pid = null
  conflict = false
  saveSoul.mockClear()
})
afterEach(async () => {
  for (const i of made.splice(0)) await i.run.stop()
  resetCurrentEngineForTests()
})

describe('the engine', () => {
  it('resume() is called once the engine is up', async () => {
    cutOff()
    const i = create()
    const resume = vi.spyOn(i.run, 'resume')
    serve(null)
    expect(resume).not.toHaveBeenCalled()
    expect(i.run.state()).toMatchObject({ status: 'waiting', waitingFor: 'importer.engineAway' })
    serve(7)
    expect(resume).toHaveBeenCalledTimes(1)
    await vi.waitFor(() => expect(i.run.state().status).toBe('done'))
    serve(null)
    serve(8)
    expect(resume).toHaveBeenCalledTimes(2)
  })

  it('a run that was cut off goes on at once when the engine is up already', async () => {
    cutOff()
    pid = 7
    const i = create()
    await vi.waitFor(() => expect(i.run.state().status).toBe('done'))
  })

  it('does not count as up while it is updated, and the run goes on after that', async () => {
    cutOff()
    const i = create()
    await i.gate.update(async () => {
      serve(7) // started to look whether the new version is healthy
      await new Promise((r) => setTimeout(r, 30))
      expect(i.run.state().status).toBe('waiting')
    })
    await vi.waitFor(() => expect(i.run.state().status).toBe('done'))
  })
})

describe('where it is offered', () => {
  it('on a Mac that is its own home, while nothing moves', async () => {
    const i = create()
    expect([i.refusal(), i.isOffered()]).toEqual([null, true])
    const thaw = freezeStateFiles([join(userData, 'prefs.json')])
    expect([i.refusal(), i.isOffered()]).toEqual(['importer.moving', false])
    thaw()
    await i.gate.move(async () => expect(i.refusal()).toBe('importer.moving'))
    fs.rmSync(source.path, { recursive: true })
    expect([i.refusal(), i.isOffered()]).toEqual([null, false])
  })

  it('not where the home is elsewhere, in doubt or cannot be read', () => {
    const self = machineId(userData)
    const dir = join(userData, 'homebase')
    const home = (id: string) => writeHomeState(dir, { homeId: 'h', generation: 1, home: id, since: 1, peers: [] })
    const i = create()
    home('vps-1')
    expect([i.refusal(), i.isOffered()]).toEqual(['importer.notHome', false])
    home(self)
    expect(i.refusal()).toBeNull()
    conflict = true
    expect(i.refusal()).toBe('importer.homeUnclear')
    conflict = false
    fs.writeFileSync(join(dir, 'home.json'), '{')
    expect([i.refusal(), i.isOffered()]).toEqual(['importer.homeUnclear', false])
  })
})

it('marks the persona that it gives the main bot, and no other', async () => {
  const { saveSoul: save } = (create().run as unknown as { d: { admin: ImporterOptions['admin'] } }).d.admin
  const file = join(userData, 'onboarding-soul.json')
  await save('dev-nisso', 'x')
  expect(fs.existsSync(file)).toBe(false)
  fs.mkdirSync(userData, { recursive: true })
  fs.writeFileSync(file, '{"sha256":"of the wizard"}')
  await save('default', 'I am Bob')
  expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ sha256: 'of the wizard', imported: expect.stringMatching(/^[0-9a-f]{64}$/) })
  expect(saveSoul).toHaveBeenLastCalledWith('default', 'I am Bob')
})

it('an agent whose bot is deleted is told apart', () => {
  const i = create()
  fs.mkdirSync(join(builtinLayout(userData).home, 'profiles', 'dev-nisso'), { recursive: true })
  i.map.set(source, 'dev', 'dev-nisso')
  i.map.set(source, 'ops', 'ops-nisso') // its folder is gone
  expect([i.isGone(source, 'dev'), i.isGone(source, 'ops'), i.isGone(source, 'new')]).toEqual([false, true, false])
  expect([i.hasBot(source, 'dev'), i.hasBot(source, 'ops'), i.hasBot(source, 'new')]).toEqual([true, false, false])
  i.map.remove('dev-nisso')
  expect([i.isGone(source, 'dev'), i.hasBot(source, 'dev')]).toEqual([true, false])
})

it('knows before a run whether the engine here can take memories', () => {
  const i = create()
  expect(i.isMemoryTooOld()).toBe(false) // none yet: that is another matter
  const layout = builtinLayout(userData)
  const pack = layout.runtime('e-core-1.0.0')
  fs.mkdirSync(join(pack, 'bin'), { recursive: true })
  fs.mkdirSync(join(pack, 'nisso_memory'))
  fs.writeFileSync(join(pack, 'bin', 'python3'), '', { mode: 0o755 })
  fs.writeFileSync(join(pack, 'nisso_memory', '__main__.py'), '')
  const cli = join(pack, 'nisso_memory', 'cli.py')
  fs.writeFileSync(join(pack, 'pack.json'), JSON.stringify({
    ...{ id: 'e-core-1.0.0', kind: 'core', hermes: { version: '1.0.0', commit: 'abc', entry: 'bin/hermes', python: 'bin/python3' } },
    ...{ plugins: { nissoMemory: 'nisso_memory' }, audit: { gatewayFleetIsolated: true }, updateMechanism: 'external' }
  }))
  const state = defaultEngineState()
  writeEngineState(layout, { ...state, core: { ...state.core, active: 'e-core-1.0.0' } })
  fs.writeFileSync(cli, 'p.add_argument("--jsonl")')
  expect(i.isMemoryTooOld()).toBe(true)
  fs.copyFileSync(join(process.cwd(), 'engine/plugins/nisso_memory/cli.py'), cli)
  expect(i.isMemoryTooOld()).toBe(false)
})
