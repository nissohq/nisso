// @vitest-environment node
import fs from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { decodeError } from '../../shared/i18n/errors'
import type { AgentChoice, ImportAgent, ImportChoice, ImportSource, ImportState } from '../../shared/importer'
import { IPC } from '../../shared/ipc'
import { resetCurrentEngineForTests } from '../engine/current'
import { isolateHome } from '../engine/fixtures'
import { importHandlers, type ImportIpcDeps } from './ipc'

const IDLE: ImportState = { status: 'idle', waitingFor: null, phase: null, agent: null, done: 0, total: 0, result: null }
let home: string
let source: ImportSource
let refusal: string | null
let picked: string | null
let agents: ImportAgent[]
let d: ImportIpcDeps
let h: ReturnType<typeof importHandlers>

const agent = (id: string): ImportAgent => ({
  ...{ id, main: id === 'default', name: id, description: '', hasSoul: true, skills: [{ id: 'notes', name: 'Notes', bundled: false }], mcp: [{ name: 'files', needsKeys: false, usesSourcePath: false }] },
  ...{ memories: { files: 0, nisso: 0 }, sessions: { people: 0, automatic: 0, people90d: 0 }, sessionsError: null, schedules: 0, tasks: 0, telegram: false, channels: [], problems: [], hindsight: null }
})
const one = (o: object = {}): AgentChoice => ({
  ...{ id: 'default', persona: false, skills: ['notes'], mcp: ['files'], memories: true, conversations: 'all', automatic: false, schedules: true, tasks: false, telegram: false },
  ...o
})
const choice = (o: object = {}): ImportChoice => ({ source, agents: [one()], keys: false, ...o })
const install = (name: string): ImportSource => {
  fs.mkdirSync(join(home, name))
  fs.writeFileSync(join(home, name, 'state.db'), '')
  return { kind: 'hermes', path: join(home, name) }
}
const call = async (channel: string, ...args: unknown[]) => h[channel](...args)
const codeOf = (p: Promise<unknown>) => p.then(() => null, (e: unknown) => decodeError(e)?.code ?? String(e))

beforeEach(() => {
  home = isolateHome()
  resetCurrentEngineForTests()
  source = install('old')
  refusal = null
  picked = null
  agents = [agent('default'), agent('dev')]
  d = {
    refusal: () => refusal,
    run: {
      sources: vi.fn(() => [source]),
      scan: vi.fn(async () => agents),
      agentsOf: vi.fn(async () => agents),
      start: vi.fn(async () => ({ ...IDLE, status: 'running' as const })),
      cancel: vi.fn(async () => IDLE),
      state: vi.fn(() => IDLE)
    },
    hindsight: vi.fn(async (_s: ImportSource, ids: string[]) => Object.fromEntries(ids.map((id) => [id, { state: 'ready' as const, count: 3 }]))),
    isGone: (_s, id) => id === 'dev',
    hasBot: (_s, id) => id === 'default',
    isMemoryTooOld: () => true,
    pickFolder: async () => picked
  }
  h = importHandlers(d)
})
afterEach(() => {
  resetCurrentEngineForTests()
  vi.restoreAllMocks()
})

it('lists, scans, counts and starts', async () => {
  expect(await call(IPC.importSources)).toEqual([source])
  const found = (await call(IPC.importScan, source)) as ImportAgent[]
  expect(found.map((a) => [a.id, a.isGone, a.hasBot])).toEqual([['default', false, true], ['dev', true, false]])
  expect(found.map((a) => a.isMemoryTooOld)).toEqual([true, true])
  expect(await call(IPC.importHindsight, source)).toEqual({ default: { state: 'ready', count: 3 }, dev: { state: 'ready', count: 3 } })
  expect(d.hindsight).toHaveBeenCalledWith(source, ['default', 'dev'])
  expect(await call(IPC.importStart, choice())).toMatchObject({ status: 'running' })
  expect(d.run.start).toHaveBeenCalledWith(choice())
  expect(d.run.scan).toHaveBeenCalledTimes(1)
})

it('importStart refuses a path that is not a source', async () => {
  fs.mkdirSync(join(home, 'photos'))
  const elsewhere = install('elsewhere') // an install, but nobody chose it
  const bad = [{ kind: 'hermes', path: join(home, 'photos') }, { kind: 'hermes', path: join(home, 'gone') }, { ...source, kind: 'openclaw' }, elsewhere, null, 'old', { kind: 'hermes', path: 4 }]
  for (const s of bad) {
    expect(await codeOf(call(IPC.importScan, s)), JSON.stringify(s)).toBe('importer.noSource')
    expect(await codeOf(call(IPC.importHindsight, s))).toBe('importer.noSource')
  }
  for (const s of bad.filter((x) => x && typeof x === 'object' && typeof x.path === 'string')) expect(await codeOf(call(IPC.importStart, choice({ source: s })))).toBe('importer.noSource')
  expect(d.run.scan).not.toHaveBeenCalled()
  expect(d.run.start).not.toHaveBeenCalled()
})

it('a folder that the user picked is a source from then on, when it holds an install', async () => {
  const other = install('elsewhere')
  expect(await call(IPC.importPickFolder)).toBeNull()
  picked = join(home, 'photos')
  expect(await codeOf(call(IPC.importPickFolder))).toBe('importer.notSource')
  picked = other.path
  expect(await call(IPC.importPickFolder)).toEqual(other)
  expect(await call(IPC.importScan, other)).toHaveLength(2)
})

it('a malformed ImportChoice is refused before anything starts', async () => {
  const bad: unknown[] = [null, 'all', {}, choice({ keys: 'yes' }), choice({ agents: {} }), choice({ agents: [] }), choice({ extra: 1 }), choice({ source: { ...source, kind: 'other' } })]
  for (const o of [{ conversations: '30d' }, { skills: 'notes' }, { skills: [1] }, { persona: 1 }, { id: 7 }, { automatic: undefined }, { more: true }]) bad.push(choice({ agents: [one(o)] }))
  for (const c of bad) expect(await codeOf(call(IPC.importStart, c)), JSON.stringify(c)).toBe('importer.failed')
  // Well formed, but not of what the scan returned.
  for (const list of [[one({ id: '../dev' })], [one(), one()], [one({ skills: ['../notes'] })], [one({ mcp: ['other'] })]]) expect(await codeOf(call(IPC.importStart, choice({ agents: list })))).toBe('importer.noAgent')
  expect(d.run.start).not.toHaveBeenCalled()
})

it('not offered to a guest of another home, nor during a move', async () => {
  for (const code of ['importer.notHome', 'importer.homeUnclear', 'importer.moving']) {
    refusal = code
    for (const [channel, arg] of [[IPC.importSources], [IPC.importPickFolder], [IPC.importScan, source], [IPC.importHindsight, source], [IPC.importStart, choice()]] as const) expect(await codeOf(call(channel, arg))).toBe(code)
    expect(await call(IPC.importState)).toEqual(IDLE)
    expect(await call(IPC.importCancel)).toEqual(IDLE)
  }
  expect(d.run.sources).not.toHaveBeenCalled()
})

it('a move that began while the source was read again keeps the import from starting', async () => {
  vi.mocked(d.run.agentsOf).mockImplementation(async () => ((refusal = 'importer.moving'), agents))
  expect(await codeOf(call(IPC.importStart, choice()))).toBe('importer.moving')
  expect(d.run.start).not.toHaveBeenCalled()
})

it('only codes get out, never the text of an error', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.mocked(d.run.scan).mockRejectedValue(new Error('token sk-very-secret in /old'))
  expect(await codeOf(call(IPC.importScan, source))).toBe('importer.failed')
  expect(JSON.stringify(log.mock.calls)).not.toContain('sk-very-secret')
})

it('an app without an engine of its own offers nothing', async () => {
  h = importHandlers(null)
  expect(await codeOf(call(IPC.importSources))).toBe('engine.notBuiltin')
  expect(await call(IPC.importState)).toEqual(IDLE)
  expect(await call(IPC.importCancel)).toEqual(IDLE)
  expect(await codeOf(call(IPC.importStart, choice()))).toBe('engine.notBuiltin')
})
