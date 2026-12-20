// @vitest-environment node
import fs from 'node:fs'
import { join } from 'node:path'
import { stringify } from 'yaml'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { decodeError, LocalizedError } from '../../shared/i18n/errors'
import { IMPORT_PHASES, type AgentChoice, type ImportAgent, type ImportChoice, type ImportSource, type ImportState } from '../../shared/importer'
import { isolateHome, tempUserData } from '../engine/fixtures'
import { builtinLayout, type BuiltinLayout } from '../engine/paths'
import { ServerUnreachableError } from '../engine-api/auth'
import { EngineHttpError } from '../engine-api/http'
import { NissoCliMissing } from '../memory/sink'
import { freezeStateFiles, StateFile } from '../state-file'
import { createBotMap } from './bot-map'
import type { ImportHelper, StageReport } from './helper'
import { ImportRun, type RunDeps } from './run'
import { WriterStopped, type WriterReport } from './stage'
import type { Writers } from './steps'

type Json = Record<string, unknown>
const SECRET = 'sk-very-secret-1234567890'
const PRIVATE = 'Anna has a doctor on Monday'
const DAY = 86_400

let userData: string
let layout: BuiltinLayout
let source: ImportSource
let log: ReturnType<typeof vi.spyOn>
/** What each part was asked to do, in order. */
let calls: string[]
let up: boolean
/** How often the engine came up. */
let starts: number
/** How often the app itself took it down. */
let stops: number
let free: number
let profiles: string[]
let conversations: Map<string, Json>
let servers: Map<string, Json[]>
let jobs: Map<string, Json[]>
/** How many conversations each agent has. */
let exported: number
let stageReport: StageReport
let tasksCame: boolean
/** Runs before the engine takes a batch of conversations; may throw. */
let beforeImport: (ids: unknown[]) => void
let waits: number[]
/** Ends a pause at once; tests that look at a waiting run put another one here. */
let wait: NonNullable<RunDeps['wait']>
const runs: ImportRun[] = []

const agent = (id: string, o: Partial<ImportAgent> = {}): ImportAgent => ({
  ...{ id, main: id === 'default', name: id === 'default' ? 'Main' : id.toUpperCase(), description: '', hasSoul: true },
  ...{ skills: [{ id: 'notes', name: 'notes', bundled: false }], mcp: [{ name: 'files', needsKeys: true, usesSourcePath: false }], memories: { files: 1, nisso: 0 } },
  ...{ sessions: { people: 3, automatic: 0, people90d: 3 }, sessionsError: null, schedules: 1, tasks: id === 'default' ? 2 : 0, channels: [], problems: [], hindsight: null },
  ...o
})
let scanned: ImportAgent[]
const choose = (id: string, o: Partial<AgentChoice> = {}): AgentChoice => ({
  ...{ id, persona: false, skills: ['notes'], mcp: ['files'], memories: true, conversations: 'all', automatic: false, schedules: true, tasks: id === 'default' },
  ...o
})
const only = (id: string, o: Partial<AgentChoice> = {}): AgentChoice => choose(id, { skills: [], mcp: [], memories: false, conversations: 'none', schedules: false, tasks: false, ...o })
const choice = (agents = [choose('default'), choose('dev')], keys = false): ImportChoice => ({ source, agents, keys })
const dirOf = (bot: string) => (bot === 'default' ? layout.home : join(layout.home, 'profiles', bot))
const journalFile = () => join(userData, 'import-run.json')
const journal = () => JSON.parse(fs.readFileSync(journalFile(), 'utf8')) as Json & { finished: string[]; runId: string }
const staged = () => (fs.existsSync(layout.importDir) ? fs.readdirSync(layout.importDir) : [])

const helper: ImportHelper = {
  scan: async () => (calls.push('scan'), scanned),
  hindsight: async (_s, ids) => Object.fromEntries(ids.map((id) => [id, { state: 'none', count: 0 }])),
  stage: async (_s, id, out, keys) => {
    calls.push(`stage ${id}${keys ? ' with keys' : ''}`)
    fs.mkdirSync(join(out, 'skills/notes'), { recursive: true })
    fs.mkdirSync(join(out, 'memories'))
    const put = (name: string, v: unknown) => fs.writeFileSync(join(out, name), typeof v === 'string' ? v : JSON.stringify(v))
    put('SOUL.md', `I am ${id}`)
    put('config.json', { description: `About ${id}`, toolsets: null, mcp_servers: { files: { command: 'npx', env: { API_KEY: keys ? SECRET : null } } }, missing_keys: keys ? {} : { files: ['env.API_KEY'] } })
    put('cron.json', { jobs: [{ id: 'j1', name: 'Morning', prompt: 'Say hello', schedule: { kind: 'cron', expr: '0 8 * * *' } }], missing_keys: {}, missing_scripts: [] })
    put('skills/notes/SKILL.md', '---\nname: notes\n---\nTake notes.')
    put('memories/MEMORY.md', PRIVATE)
    put('memories/entries.jsonl', JSON.stringify({ content: PRIVATE, file: 'MEMORY.md' }))
    return stageReport
  },
  sessions: async (_s, id, out, { since, automatic }) => {
    calls.push(`sessions ${id} ${since}${automatic ? ' automatic' : ''}`)
    const line = (n: number) => ({ id: `${id}-${n}`, title: `Talk ${id} ${n}`, parent_session_id: null, started_at: n, messages: [{ role: 'user', content: PRIVATE, timestamp: n }] })
    fs.writeFileSync(out, Array.from({ length: exported }, (_, n) => `${JSON.stringify(line(n))}\n`).join(''))
    return { count: exported, failed: [], error: null }
  },
  tasks: async (_s, bots) => {
    calls.push(`tasks ${JSON.stringify(bots)}`)
    const isFirst = !tasksCame
    tasksCame = true
    return { tasks: isFirst ? 2 : 0, existing: isFirst ? 0 : 2, paused: isFirst ? 1 : 0, unassigned: 0, modelsCleared: 0, lostFiles: 0, unreadable: [], archived: [] }
  },
  retired: async () => []
}

/** The engine's conversations, with the rules that matter here. */
const http = {
  get: async (path: string) => {
    if (path === '/api/sessions') return { sessions: [...conversations].map(([id, s]) => ({ id, title: s.title })), total: conversations.size }
    const id = path.split('/')[3]
    return { exists: conversations.has(id), runtime_revision: 0 }
  },
  send: async (_method: string, _path: string, body: { sessions: Json[] }) => {
    beforeImport(body.sessions.map((s) => s.id))
    const skipped = body.sessions.filter((s) => conversations.has(String(s.id))).map((s) => s.id)
    for (const s of body.sessions) conversations.set(String(s.id), s)
    return { ok: true, skipped_ids: skipped, detached: 0 }
  }
} as unknown as RunDeps['http']

const make = (bot: string) => {
  profiles.push(bot)
  fs.mkdirSync(dirOf(bot), { recursive: true })
}
const of = <T,>(all: Map<string, T[]>, bot: string): T[] => all.get(bot) ?? all.set(bot, []).get(bot)!
const admin = {
  profiles: async () => profiles.map((name) => ({ name, displayName: name })),
  saveSoul: async () => {},
  saveDescription: async (bot: string, text: string) => void calls.push(`description ${bot}: ${text}`),
  toolsets: async () => [],
  setToolset: async () => {},
  modelInfo: async () => ({ provider: 'p', model: 'm' }),
  setModel: async () => ({ ok: true }),
  mcpServers: async (bot: string) => of(servers, bot),
  addMcpServer: async (name: string, entry: Json, bot: string) => {
    of(servers, bot).push({ name, enabled: entry.enabled !== false, command: entry.command })
    fs.writeFileSync(join(dirOf(bot), 'config.yaml'), stringify({ mcp_servers: { [name]: entry } }))
  }
} as unknown as RunDeps['admin']
const cron = {
  cronJobs: async (bot: string) => of(jobs, bot),
  cronCreate: async (input: Json, bot: string) => {
    const job = { ...input, id: `n${of(jobs, bot).length}`, enabled: false, state: 'paused' }
    of(jobs, bot).push(job)
    return job
  }
} as unknown as RunDeps['cron']

function open(o: Partial<RunDeps> = {}): ImportRun {
  const run = new ImportRun({
    layout, helper, admin, cron, http,
    journal: new StateFile(journalFile()),
    map: createBotMap(new StateFile(join(userData, 'import-bots.json'))),
    findSources: () => [source],
    engineUp: async () => up,
    engineStarts: () => starts,
    engineStops: () => stops,
    freeSpace: async () => free,
    createBot: async (i) => (make(i.id), { id: i.id, created: true, steps: [], warnings: [] }),
    appMcp: { gate: false } as RunDeps['appMcp'],
    backend: async () => 'none',
    runCli: async () => ({ code: 0, stdout: '' }),
    hindsight: async () => { throw new Error('not asked for') },
    wait: (ms, signal) => (waits.push(ms), wait(ms, signal)),
    ...o
  })
  runs.push(run)
  return run
}

/** Writers that only note that they were called. */
function fakes(o: Partial<Writers> = {}): Writers {
  const note = (phase: string) => async (_d: unknown, stage: string) => (calls.push(`${phase} ${stage.split('/').at(-1)}`), { done: 1, skipped: [] })
  return {
    writeAgent: async (d, s, a) => {
      calls.push(`agents ${a.id}`)
      const bot = a.main ? 'default' : `${a.id}-nisso`
      if (!profiles.includes(bot)) make(bot)
      d.map.set(s, a.id, bot)
      return { bot, created: !a.main, warnings: [] }
    },
    writeSkills: async (stage) => ({ ...(await note('skills')(null, stage)), renames: { notes: 'notes-imported' } }),
    writeMcp: note('mcp'),
    writeSchedules: note('schedules'),
    writeTasks: async () => (calls.push('tasks'), { done: 1, skipped: [] }),
    writeMemories: note('memories'),
    writeConversations: note('conversations') as Writers['writeConversations'],
    ...o
  }
}

const ended = (run: ImportRun) => vi.waitFor(() => expect(run.state().status).toMatch(/done|cancelled/), { timeout: 4000, interval: 5 })
const waiting = (run: ImportRun, code: string) => vi.waitFor(() => expect(run.state()).toMatchObject({ status: 'waiting', waitingFor: code }), { timeout: 4000, interval: 5 })
const codeOf = (p: Promise<unknown>) => p.then(() => null, (e: unknown) => decodeError(e)?.code)
const resultOf = (run: ImportRun, id: string) => run.state().result!.agents.find((a) => a.id === id)!
/** A pause that lasts until somebody ends it. */
const untilWoken: NonNullable<RunDeps['wait']> = (_ms, signal) => new Promise((resolve) => signal.addEventListener('abort', () => resolve(undefined)))
const full = async (c = choice(), o: Partial<RunDeps> = {}) => {
  const run = open(o)
  await run.start(c)
  await ended(run)
  return run
}

beforeEach(() => {
  isolateHome()
  userData = tempUserData()
  layout = builtinLayout(userData)
  source = { kind: 'hermes', path: join(process.env.HOME!, 'old') }
  fs.mkdirSync(source.path)
  fs.mkdirSync(layout.home, { recursive: true })
  calls = []
  waits = []
  up = true
  starts = 1
  stops = 0
  free = 1e12
  profiles = ['default']
  conversations = new Map()
  servers = new Map()
  jobs = new Map()
  exported = 3
  scanned = [agent('default'), agent('dev')]
  tasksCame = false
  stageReport = { problems: [], leftOut: [], notBrought: [] }
  beforeImport = () => {}
  wait = () => new Promise((resolve) => setImmediate(resolve))
  log = vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(async () => {
  for (const run of runs.splice(0)) await run.stop()
  vi.restoreAllMocks()
})

describe('a run', () => {
  it('phases run in the order of ImportPhase, each for all agents', async () => {
    const run = open({ writers: fakes() })
    expect(run.state()).toEqual({ status: 'idle', waitingFor: null, phase: null, agent: null, done: 0, total: 0, result: null })
    await run.start(choice())
    expect(calls.filter((c) => /^(agents|stage)/.test(c))).toEqual(['stage default', 'agents default', 'stage dev', 'agents dev'])
    await ended(run)
    const order = calls.map((c) => c.split(' ')[0]).filter((c) => (IMPORT_PHASES as readonly string[]).includes(c))
    expect(order).toEqual(IMPORT_PHASES.flatMap((p) => (p === 'tasks' ? [p] : [p, p])))
    expect(journal().finished).toEqual(expect.arrayContaining(['default/agents', 'dev/memories/none', 'dev/conversations']))
    expect(resultOf(run, 'dev')).toMatchObject({ name: 'DEV', bot: 'dev-nisso', done: { agents: 1, skills: 1, conversations: 1 } })
    expect(run.busy()).toBe(false)
  })

  it('only what was chosen is done', async () => {
    const run = await full(choice([only('default'), only('dev', { skills: ['notes'] })]), { writers: fakes() })
    expect(calls.filter((c) => !/stage|scan|agents/.test(c))).toEqual(['skills agent-1'])
    expect(resultOf(run, 'default').done).toEqual({ agents: 0 })
  })

  it('start() resolves when the agents are written; the rest continues', async () => {
    const writing: (() => void)[] = []
    const writers = fakes({ writeSkills: () => new Promise((resolve) => writing.push(() => resolve({ done: 1, skipped: [], renames: {} }))) })
    const run = open({ writers })
    expect((await run.start(choice())).result!.agents.map((a) => a.bot)).toEqual(['default', 'dev-nisso'])
    await vi.waitFor(() => expect(writing).toHaveLength(1))
    expect(run.state()).toMatchObject({ status: 'running', phase: 'skills', agent: 'default', done: 0, total: 2 })
    expect(run.busy()).toBe(true)
    writing[0]()
    await vi.waitFor(() => expect(writing).toHaveLength(2))
    expect(run.state()).toMatchObject({ agent: 'dev', done: 1, total: 2 })
    writing[1]()
    await ended(run)
  })

  it('what one writer needs of another, of the scan and of the stage is passed on', async () => {
    scanned = [agent('default'), agent('dev', { mcp: [{ name: 'files', needsKeys: false, usesSourcePath: true }] }), agent('third')]
    const seen: Json = {}
    const base = fakes()
    await full(choice([choose('dev', { conversations: '90d', automatic: true })]), {
      now: () => 1_000 * 100 * DAY,
      writers: fakes({
        writeAgent: (d, s, a, c, stage) => (Object.assign(seen, { ids: d.sourceIds, description: a.description }), base.writeAgent(d, s, a, c, stage)),
        writeMcp: async (d) => (Object.assign(seen, { source: d.usesSourcePath }), { done: 0, skipped: [] }),
        writeSchedules: async (d) => (Object.assign(seen, { names: d.skillNames, path: d.sourcePath }), { done: 0, skipped: [] }),
        writeConversations: async (d) => (Object.assign(seen, { free: await d.freeSpace!(), retiredNow: await d.retiredNow!() }), { done: 0, skipped: [] })
      })
    })
    expect(seen).toEqual({
      ...{ ids: ['default', 'dev', 'third'], description: 'About dev', source: ['files'], names: { notes: 'notes-imported' }, path: source.path },
      ...{ free: 1e12, retiredNow: new Set() }
    })
    expect(calls).toContain(`sessions dev ${10 * DAY} automatic`)
  })

  it('a failing agent or phase is listed and the others go on', async () => {
    const base = fakes()
    const run = await full(choice(), {
      writers: fakes({
        writeAgent: async (...a) => {
          if (a[2].id === 'dev') throw new LocalizedError('importer.agentFailed', { name: 'DEV' })
          return base.writeAgent(...a)
        },
        writeMcp: async () => {
          throw new Error(SECRET)
        }
      })
    })
    expect(resultOf(run, 'dev')).toMatchObject({ bot: null, done: {}, skipped: [{ phase: 'agents', name: 'DEV', reason: 'failed' }] })
    expect(resultOf(run, 'default')).toMatchObject({ skipped: [{ phase: 'mcp', name: 'mcp', reason: 'failed' }], done: { skills: 1, schedules: 1, conversations: 1 } })
    expect(calls.filter((c) => c.endsWith('agent-1'))).toEqual([])
  })

  it('a bot that the map knows as deleted gets nothing, also when another one has its id now', async () => {
    const run = await full(choice([only('dev', { memories: true })]), {
      writers: fakes({
        writeAgent: async (d, s, a) => {
          make('dev-nisso')
          d.map.set(s, a.id, 'dev-nisso')
          d.map.remove('dev-nisso')
          return { bot: 'dev-nisso', created: true, warnings: [] }
        }
      })
    })
    expect(calls).not.toContain('memories agent-0')
    expect(resultOf(run, 'dev')).toMatchObject({ done: { agents: 1 }, skipped: [{ phase: 'memories', reason: 'failed' }] })
  })

  it('a bot that was deleted meanwhile gets nothing', async () => {
    const base = fakes()
    const run = await full(choice([choose('dev')]), {
      writers: fakes({ writeSkills: async (...a) => (fs.rmSync(dirOf('dev-nisso'), { recursive: true }), base.writeSkills(...a)) })
    })
    expect(resultOf(run, 'dev').skipped.map((s) => `${s.phase} ${s.reason}`)).toEqual(['mcp', 'schedules', 'memories', 'conversations'].map((p) => `${p} failed`))
    expect(fs.existsSync(dirOf('dev-nisso'))).toBe(false)
  })

  it('tells what the stage could not bring, what has no place and which channels stay behind', async () => {
    scanned = [agent('default', { channels: ['discord', 'telegram'], skills: [{ id: 'notes', name: 'n', bundled: false }, { id: 'stock', name: 's', bundled: true }, { id: 'lost', name: 'l', bundled: false }] })]
    stageReport = {
      problems: ['config', 'cron', 'hindsight'],
      leftOut: [{ skill: 'notes', path: 'out' }, { skill: 'lost', path: 'SKILL.md' }, { skill: 'other', path: 'x' }],
      notBrought: ['TOOLS.md', 'mcp_oauth:files', 'mcp_oauth:unchosen']
    }
    const run = await full(choice([choose('default', { skills: ['lost', 'notes', 'stock'], schedules: false, conversations: 'all' })]), {
      helper: { ...helper, sessions: async (...a) => ({ ...(await helper.sessions(...a)), failed: ['x', 'y'], error: 'newerVersion' }) }
    })
    const { skipped } = resultOf(run, 'default')
    const of = (phase: string) => skipped.filter((s) => s.phase === phase).map((s) => [s.name, s.reason, s.count])
    expect(of('agents')).toEqual([
      ['config', 'unreadable', undefined], ['TOOLS.md', 'noCounterpart', undefined], ['discord', 'channels', undefined], ['telegram', 'channels', undefined]
    ])
    expect(of('skills')).toEqual([['lost', 'unreadable', undefined], ['stock', 'exists', undefined], ['notes/out', 'unreadable', undefined]])
    expect(of('schedules')).toEqual([])
    expect(of('mcp')).toContainEqual(['mcp_oauth:files', 'noCounterpart', undefined])
    expect(JSON.stringify(skipped)).not.toContain('unchosen')
    expect(of('memories')).toContainEqual(['hindsight', 'unreadable', undefined])
    expect(of('conversations')).toEqual([['conversations', 'unreadable', 2], ['conversations', 'newerVersion', undefined]])
  })

  it('says that the old personality came, and that the keys were asked for', async () => {
    const run = await full(choice([only('default', { persona: true }), only('dev')]))
    expect(resultOf(run, 'default')).toMatchObject({ persona: true, done: { agents: 0 } })
    expect(resultOf(run, 'dev').persona).toBeUndefined()
    expect(run.state().result!.keys).toBeUndefined()
    expect((await full(choice([only('default')], true))).state().result!.keys).toBe(true)
    expect(resultOf(run, 'default').persona).toBe(true)
  })

  it('does not say so of a personality that could not be written', async () => {
    const base = fakes()
    const run = await full(choice([only('default', { persona: true })]), { writers: fakes({ writeAgent: async (...a) => ({ ...(await base.writeAgent(...a)), warnings: ['soul'] }) }) })
    expect(resultOf(run, 'default').persona).toBeUndefined()
  })

  it("warnings come along, an agent's as code and detail", async () => {
    const base = fakes()
    const run = await full(choice([only('dev', { mcp: ['files'] })]), {
      writers: fakes({
        writeAgent: async (...a) => ({ ...(await base.writeAgent(...a)), warnings: ['soul', 'toolset:web:x'] }),
        writeMcp: async () => ({ done: 1, skipped: [{ name: 'files', reason: 'needsKeys', missing: ['env.A'] }], warnings: [{ name: 'files', code: 'usesSourcePath' }] })
      })
    })
    expect(resultOf(run, 'dev')).toMatchObject({
      skipped: [{ phase: 'mcp', name: 'files', reason: 'needsKeys', missing: ['env.A'] }],
      warnings: [{ phase: 'agents', name: 'DEV', code: 'soul' }, { phase: 'agents', name: 'DEV', code: 'toolset', detail: 'web:x' }, { phase: 'mcp', name: 'files', code: 'usesSourcePath' }]
    })
  })

  it('each Hindsight bank goes to one bot, and an empty one is not worth a line', async () => {
    const config = (dir: string, v: Json) => (fs.mkdirSync(join(dir, 'hindsight'), { recursive: true }), fs.writeFileSync(join(dir, 'hindsight/config.json'), JSON.stringify(v)))
    config(source.path, { bank_id: 'main' })
    config(join(source.path, 'profiles/dev'), { bank_id: 'own', shared_bank_id: 'main' })
    const banks: Json = {}
    const asked: string[][] = []
    const run = await full(choice([only('default'), only('dev', { memories: true })]), {
      helper: { ...helper, hindsight: async (_s, ids) => (asked.push(ids), { dev: { state: 'ready', count: 0 } }) },
      writers: fakes({
        writeMemories: async (d, _stage, bot) => {
          banks[bot] = d.banks.map((b) => b.bankId)
          return { done: 0, skipped: [{ name: 'own', reason: 'unreadable' }, { name: 'MEMORY.md', reason: 'unreadable' }, { name: 'main', reason: 'unreadable', count: 2 }] }
        }
      })
    })
    // The main agent's memories were not chosen, so the bank it shares is read for the other one.
    expect([asked, banks]).toEqual([[['dev']], { 'dev-nisso': ['own', 'main'] }])
    expect(resultOf(run, 'dev').skipped.map((s) => s.name)).toEqual(['MEMORY.md', 'main'])
  })
})

describe('start', () => {
  it('refuses a second run', async () => {
    wait = untilWoken
    up = false
    const run = open({ writers: fakes() })
    const first = run.start(choice())
    expect(await codeOf(run.start(choice()))).toBe('importer.alreadyRunning')
    await waiting(run, 'importer.engineAway')
    await run.stop()
    await first
    // Also one that waits to be resumed.
    expect(await codeOf(open({ writers: fakes() }).start(choice()))).toBe('importer.alreadyRunning')
  })

  it('too little free space refuses before anything is written', async () => {
    fs.mkdirSync(join(source.path, 'profiles/dev'), { recursive: true })
    fs.writeFileSync(join(source.path, 'state.db'), Buffer.alloc(600))
    fs.writeFileSync(join(source.path, 'profiles/dev/state.db'), Buffer.alloc(300))
    fs.writeFileSync(join(source.path, 'profiles/dev/state.db-wal'), Buffer.alloc(100))
    free = 1_999
    const run = open({ writers: fakes() })
    expect(await codeOf(run.start(choice()))).toBe('importer.noSpace')
    expect([fs.existsSync(journalFile()), staged(), run.state().status, calls]).toEqual([false, [], 'idle', ['scan']])
    // Conversations that stay there need no room.
    await run.start(choice([choose('default', { conversations: 'none' }), choose('dev')]))
    await ended(run)
    free = 2_000
    expect((await full(choice(), { writers: fakes() })).state().status).toBe('done')
  })

  it('refuses an agent that is not there, and uses the scan the user saw', async () => {
    const run = open({ writers: fakes() })
    await run.scan(source)
    expect(await codeOf(run.start(choice([choose('../x')])))).toBe('importer.noAgent')
    expect(await codeOf(run.start(choice([])))).toBe('importer.noAgent')
    await run.start(choice())
    await ended(run)
    expect(calls.filter((c) => c === 'scan')).toHaveLength(1)
  })

  it('a cancel while the source is still read starts nothing', async () => {
    const scan = vi.fn<ImportHelper['scan']>((_s, signal) => new Promise((_, reject) => signal!.addEventListener('abort', () => reject(new LocalizedError('importer.cancelled')))))
    const run = open({ helper: { ...helper, scan } })
    const started = codeOf(run.start(choice()))
    await vi.waitFor(() => expect(scan).toHaveBeenCalled())
    expect(run.state()).toMatchObject({ status: 'running', phase: 'agents', result: null })
    expect((await run.cancel()).status).toBe('idle')
    expect(await started).toBe('importer.cancelled')
    expect(fs.existsSync(journalFile())).toBe(false)
  })
})

describe('waiting', () => {
  it('waits while the engine is not up, status waiting', async () => {
    up = false
    const run = open({ writers: fakes(), wait: undefined })
    const started = run.start(choice())
    await waiting(run, 'importer.engineAway')
    expect([run.busy(), calls]).toEqual([false, ['scan']])
    up = true
    await run.resume()
    expect((await started).result!.agents[0].bot).toBe('default')
    await ended(run)
  })

  it('a writer that is cut off goes on once the engine is back, and its counts are not added up', async () => {
    let n = 0
    const run = await full(choice([only('default', { conversations: 'all' })]), {
      writers: fakes({
        writeConversations: async () => {
          if (++n === 1) throw new WriterStopped('importer.conversationsFailed', { done: 1, skipped: [{ name: 'conversations', reason: 'exists', count: 1 }] })
          return { done: 2, skipped: [{ name: 'conversations', reason: 'exists', count: 1 }] }
        }
      })
    })
    expect(resultOf(run, 'default')).toMatchObject({ done: { conversations: 2 }, skipped: [{ phase: 'conversations', name: 'conversations', reason: 'exists', count: 1 }] })
    expect(waits).toHaveLength(1)
  })

  it('servers that failed because the engine went away are tried again, and count as brought', async () => {
    const reports: WriterReport[] = [
      { done: 2, skipped: [{ name: 'mine', reason: 'exists' }, { name: 'c', reason: 'failed' }] },
      { done: 1, skipped: [{ name: 'mine', reason: 'exists' }, { name: 'a', reason: 'exists' }, { name: 'b', reason: 'exists' }] }
    ]
    wait = async () => void (up = true)
    const run = await full(choice([only('default', { mcp: ['mine', 'a', 'b', 'c'] })]), { writers: fakes({ writeMcp: async () => ((up = reports.length < 2), reports.shift()!) }) })
    expect(resultOf(run, 'default')).toMatchObject({ done: { mcp: 3 }, skipped: [{ name: 'mine', reason: 'exists' }] })
  })

  it('a full disk waits with growing pauses, and resume() tries at once', async () => {
    let stops = 4
    const run = open({
      writers: fakes({
        writeConversations: async () => {
          if (stops-- > 0) throw new WriterStopped('importer.diskFull', { done: 0, skipped: [] })
          return { done: 1, skipped: [] }
        }
      })
    })
    wait = (ms, signal) => (waits.length < 3 ? Promise.resolve() : untilWoken(ms, signal))
    await run.start(choice([only('default', { conversations: 'all' })]))
    await vi.waitFor(() => expect(waits).toHaveLength(3))
    expect(run.state()).toMatchObject({ status: 'waiting', waitingFor: 'importer.diskFull', phase: 'conversations' })
    expect(waits).toEqual([...waits].sort((a, b) => a - b))
    expect(new Set(waits).size).toBe(3)
    await run.resume()
    await vi.waitFor(() => expect(waits).toHaveLength(4))
    await run.resume()
    await ended(run)
    expect(resultOf(run, 'default').done.conversations).toBe(1)
  })

  it.each(['importer.conversationsFailed', 'importer.diskFull'])('a writer that keeps stopping without progress ends as failed: %s', async (code) => {
    let n = 0
    const run = await full(choice([only('default', { conversations: 'all' }), only('dev', { conversations: 'all' })]), {
      writers: fakes({
        writeConversations: async (_d, _file, bot) => {
          if (bot !== 'default') return { done: 3, skipped: [] }
          n++
          throw new WriterStopped(code, { done: Math.min(n, 3), skipped: [] })
        }
      })
    })
    expect(n).toBeGreaterThan(5)
    expect(resultOf(run, 'default')).toMatchObject({ done: { conversations: 3 }, skipped: [{ phase: 'conversations', name: 'conversations', reason: 'failed' }] })
    expect(resultOf(run, 'dev').done.conversations).toBe(3)
  })

  it('an engine that answers with an error of its own is tried again; a refusal is not', async () => {
    const errors = [new EngineHttpError(503, ''), new EngineHttpError(400, '')]
    let n = 0
    const run = await full(choice([only('default', { mcp: ['files'] })]), {
      writers: fakes({
        writeMcp: async () => {
          throw errors[n++]
        }
      })
    })
    expect([n, waits.length, resultOf(run, 'default').skipped]).toEqual([2, 1, [{ phase: 'mcp', name: 'mcp', reason: 'failed' }]])
  })

  it("a moment in which the bot's own database cannot be read is not the old install's fault", async () => {
    const fails = [true, false]
    const run = await full(choice([only('default', { conversations: 'all' })]), {
      helper: { ...helper, retired: async () => (fails.shift() ? Promise.reject(new LocalizedError('importer.unreadable')) : []) },
      writers: fakes()
    })
    expect([waits.length, resultOf(run, 'default').skipped, resultOf(run, 'default').done.conversations]).toEqual([1, [], 1])
  })

  it('waits for the choice of the memory', async () => {
    let chosen = (_: 'nisso') => {}
    const run = open({ writers: fakes(), backend: () => new Promise((resolve) => (chosen = resolve)) })
    await run.start(choice([only('default', { memories: true })]))
    await waiting(run, 'importer.memoryNotReady')
    expect(run.busy()).toBe(false)
    chosen('nisso')
    await ended(run)
    expect(journal().finished).toContain('default/memories/nisso')
  })
})

describe('quit, cancel and resume', () => {
  it('quit during conversations, then resume(): every conversation once', async () => {
    exported = 1200 // three requests
    let requests = 0
    const run = open()
    let stopped: Promise<void> | null = null
    beforeImport = () => void (++requests === 2 && (stopped = run.stop()))
    await run.start(choice([only('default', { conversations: 'all' })]))
    await vi.waitFor(() => expect(stopped).not.toBeNull())
    await stopped
    expect(conversations.size).toBe(1000)
    expect(staged()).toHaveLength(1)
    const next = open()
    expect(next.state()).toMatchObject({ status: 'waiting', phase: 'conversations' })
    await next.resume()
    await ended(next)
    expect([conversations.size, requests]).toEqual([1200, 3])
    expect(resultOf(next, 'default')).toMatchObject({ done: { conversations: 1200 }, skipped: [] })
    expect(calls.filter((c) => /^(stage|sessions)/.test(c))).toEqual(['stage default', 'sessions default null'])
  })

  /** A run that was quit in its skills phase. */
  const quitInSkills = async (keys = false) => {
    const run = open({ writers: fakes({ writeSkills: async () => (void run.stop(), Promise.reject(new Error('cut off'))) }), now: () => 1_000 * 100 * DAY })
    await run.start(choice([choose('default', { conversations: '90d' })], keys))
    await run.stop()
    expect(staged()).toEqual([journal().runId])
    calls = []
  }

  it('resume() goes on with a whole stage, and exports the same days', async () => {
    await quitInSkills()
    fs.mkdirSync(join(layout.importDir, 'work-old'))
    fs.mkdirSync(join(layout.importDir, 'another-run'))
    const run = open({ writers: fakes(), now: () => 1_000 * 200 * DAY })
    await run.resume()
    await ended(run)
    expect(calls).toEqual(['skills agent-0', 'mcp agent-0', 'schedules agent-0', 'tasks', 'memories agent-0', `sessions default ${10 * DAY}`, expect.stringMatching(/^conversations/)])
    expect(staged()).toEqual([])
  })

  it.each(['gone', 'cut half-way'])('resume() stages again when staging is %s', async (how) => {
    await quitInSkills()
    const dir = join(layout.importDir, journal().runId)
    if (how === 'gone') fs.rmSync(dir, { recursive: true })
    else fs.rmSync(join(dir, 'agent-0.complete'))
    const run = open({ writers: fakes() })
    await run.resume()
    await ended(run)
    expect(calls.slice(0, 2)).toEqual(['stage default', 'skills agent-0'])
  })

  it('resume() asks for the keys again: a run with keys restages from the source', async () => {
    await quitInSkills(true)
    expect(fs.readFileSync(journalFile(), 'utf8')).not.toContain(SECRET)
    fs.rmSync(join(layout.importDir, journal().runId), { recursive: true })
    const run = open({ writers: fakes() })
    await run.resume()
    await ended(run)
    expect(calls[0]).toBe('stage default with keys')
  })

  it('staging is removed after done and after cancel, and the result stays', async () => {
    const run = open({ writers: fakes({ writeConversations: async (d) => {
      await vi.waitFor(() => expect(d.cancelled()).toBe(true))
      throw new WriterStopped('importer.cancelled', { done: 7, skipped: [] })
    } }) })
    await run.start(choice())
    await vi.waitFor(() => expect(run.state().phase).toBe('conversations'))
    expect(staged()).toHaveLength(1)
    expect((await run.cancel()).status).toBe('cancelled')
    expect([staged(), run.busy()]).toEqual([[], false])
    expect(resultOf(run, 'default').done).toMatchObject({ skills: 1, conversations: 7 })
    const later = open({ writers: fakes() })
    expect(later.state()).toMatchObject({ status: 'cancelled', waitingFor: null, result: { agents: [{ done: { conversations: 7 } }, {}] } })
    await later.resume()
    expect(later.state().status).toBe('cancelled')
    await later.start(choice())
    await ended(later)
    expect(staged()).toEqual([])
  })

  it('a cancel ends the pause, the helper and a run that was not resumed yet', async () => {
    up = false
    wait = untilWoken
    const run = open({ writers: fakes() })
    void run.start(choice())
    await waiting(run, 'importer.engineAway')
    await run.stop()
    expect((await open().cancel()).status).toBe('cancelled')
    up = true
    const aborted = vi.fn()
    const stage = vi.fn<ImportHelper['stage']>((_s, _a, _o, _k, signal) => new Promise((_, reject) => signal!.addEventListener('abort', () => (aborted(), reject(new LocalizedError('importer.cancelled'))))))
    const next = open({ writers: fakes(), helper: { ...helper, stage } })
    const started = next.start(choice())
    await vi.waitFor(() => expect(stage).toHaveBeenCalled())
    expect((await next.cancel()).status).toBe('cancelled')
    expect((await started).status).toBe('cancelled')
    expect(aborted).toHaveBeenCalledTimes(1)
    expect(resultOf(next, 'default').skipped).toEqual([])
  })

  it.each([['damaged', '{"version":1,'], ['newer', '{"version":2,"status":"running"}'], ['of another shape', '{"version":1,"status":"running","runId":"../../home"}']])('a journal that is %s is set aside', async (_what, text) => {
    fs.writeFileSync(journalFile(), text)
    fs.mkdirSync(join(layout.importDir, 'old'), { recursive: true })
    const run = open({ writers: fakes() })
    expect(run.state().status).toBe('idle')
    expect(fs.readFileSync(`${journalFile()}.damaged`, 'utf8')).toBe(text)
    await run.resume()
    await vi.waitFor(() => expect(staged()).toEqual([]))
    expect(fs.existsSync(layout.home)).toBe(true)
    await run.start(choice())
    await ended(run)
  })
})

describe('with the real writers', () => {
  it('the tasks come once all bots are there, also those that an earlier run made', async () => {
    const first = await full(choice([only('dev')]))
    expect(resultOf(first, 'dev').done.tasks).toBeUndefined()
    calls = []
    const run = await full(choice([only('default', { tasks: true })]))
    // Without a stage: the tasks are read and written in one go.
    expect(calls.filter((c) => /^(stage|tasks)/.test(c))).toEqual(['stage default', 'tasks {"default":"default","dev":"dev-nisso"}'])
    expect(resultOf(run, 'default')).toMatchObject({ done: { tasks: 2 }, warnings: [{ phase: 'tasks', name: 'tasks', code: 'tasksPaused', count: 1 }] })
    expect(resultOf(await full(choice([only('default', { tasks: true })])), 'default')).toMatchObject({ done: { tasks: 0 }, skipped: [{ phase: 'tasks', name: 'tasks', reason: 'exists', count: 2 }] })
  })

  it('a journal from before the tasks were a choice is still read', async () => {
    await full(choice([only('default', { tasks: true })]))
    const old = journal() as unknown as { choice: { agents: Json[] } }
    for (const a of old.choice.agents) delete a.tasks
    fs.writeFileSync(journalFile(), JSON.stringify(old))
    expect(open().state().status).toBe('done')
    expect(fs.existsSync(`${journalFile()}.damaged`)).toBe(false)
  })

  it('a source with a Telegram bot: the bot comes without its token, its job goes to the app, and the channels are named', async () => {
    scanned = [agent('default', { channels: ['discord', 'telegram'] })]
    const stage = helper.stage
    const run = await full(choice([only('default', { schedules: true })], true), {
      helper: { ...helper, stage: async (s, id, out, keys) => {
        const r = await stage(s, id, out, keys)
        const job = { id: 'j1', name: 'Morning', prompt: 'Say hello', schedule: { kind: 'cron', expr: '0 8 * * *' }, deliver: 'telegram:42', origin: { platform: 'telegram', chat_id: '42' } }
        fs.writeFileSync(join(out, 'cron.json'), JSON.stringify({ jobs: [job], missing_keys: {}, missing_scripts: [] }))
        return r
      } }
    })
    expect(jobs.get('default')!.map((j) => j.deliver)).toEqual(['local'])
    const r = resultOf(run, 'default')
    expect(r.skipped.filter((x) => x.reason === 'channels')).toEqual([{ phase: 'agents', name: 'discord', reason: 'channels' }, { phase: 'agents', name: 'telegram', reason: 'channels' }])
    expect(r.warnings).toContainEqual({ phase: 'schedules', name: 'Morning', code: 'fieldsDropped', detail: 'deliver' })
    expect(Object.keys(r.done)).not.toContain('telegram')
    const env = join(dirOf('default'), '.env')
    expect(fs.existsSync(env) ? fs.readFileSync(env, 'utf8') : '').not.toMatch(/TELEGRAM/)
  })

  it('a journal from when Telegram came along is still read, and its channels are named', async () => {
    scanned = [agent('default', { channels: ['discord'] }), agent('dev')]
    await full(choice([only('default', { schedules: true }), only('dev')]))
    const old = journal() as unknown as Json & { phase: string; choice: { agents: Json[] }; result: { agents: Json[] } }
    for (const a of old.choice.agents) a.telegram = a.id === 'default'
    old.status = 'running'
    old.phase = 'telegram'
    const [main] = old.result.agents as { done: Json; skipped: Json[]; warnings: Json[] }[]
    main.done.telegram = 1
    main.skipped = [{ phase: 'telegram', name: 'Telegram', reason: 'needsKeys', missing: ['TELEGRAM_BOT_TOKEN'] }, { phase: 'telegram', name: 'discord', reason: 'setUpAgain' }]
    main.warnings = [{ phase: 'telegram', name: 'Telegram', code: 'allowedUsersKept' }]
    const [first] = old.agents as { stage: Json }[]
    first.stage = { problems: [], leftOut: [], notBrought: ['TOOLS.md', 'telegram_groups'] }
    fs.writeFileSync(journalFile(), JSON.stringify(old))
    const run = open({ writers: fakes() })
    expect(fs.existsSync(`${journalFile()}.damaged`)).toBe(false)
    await run.resume()
    await ended(run)
    const r = resultOf(run, 'default')
    expect(run.state().status).toBe('done')
    expect(r.skipped).toEqual([{ phase: 'agents', name: 'discord', reason: 'channels' }, { phase: 'agents', name: 'telegram', reason: 'channels' }])
    expect([r.warnings, Object.keys(r.done)]).toEqual([[], ['agents', 'schedules']])
    expect(JSON.stringify(journal())).not.toMatch(/"phase":"telegram"|"telegram":|TELEGRAM|telegram_|allowedUsersKept/)
  })

  it('no secret from the fixture appears in the journal, the state or the console', async () => {
    const all = [log, vi.spyOn(console, 'log'), vi.spyOn(console, 'warn').mockImplementation(() => {})]
    const run = open()
    const seen: ImportState[] = []
    const written: string[] = []
    run.on('state', (s: ImportState) => (seen.push(structuredClone(s)), written.push(fs.readFileSync(journalFile(), 'utf8'))))
    await run.start(choice(undefined, true))
    await ended(run)
    const text = JSON.stringify([seen, written, journal(), run.state(), all.map((s) => s.mock.calls)])
    expect(seen.length).toBeGreaterThan(0)
    expect(text).not.toContain(SECRET)
    expect(text).not.toContain(PRIVATE)
    expect(fs.statSync(journalFile()).mode & 0o777).toBe(0o600)
  })

  it('memories wait for an engine that can take them', async () => {
    let n = 0
    const runCli: RunDeps['runCli'] = async () => {
      if (++n === 1) throw new NissoCliMissing()
      return { code: 0, stdout: '{"ok": true, "refused": []}' }
    }
    const codes = new Set<string | null>()
    wait = async () => void codes.add(run.state().waitingFor)
    const run = open({ backend: async () => 'nisso', runCli })
    await run.start(choice([only('dev', { memories: true })]))
    await ended(run)
    expect([...codes]).toEqual(['importer.engineMissing'])
    expect(resultOf(run, 'dev')).toMatchObject({ done: { memories: 1 }, skipped: [] })
  })

  it('an engine that is too old for memories holds nothing up: they are listed, and the rest comes', async () => {
    const runCli = vi.fn<RunDeps['runCli']>(async () => ({ code: 1, stdout: '{"ok": false, "error": "bad arguments"}' }))
    const waits: string[] = []
    wait = async () => void waits.push(String(run.state().waitingFor))
    const run = open({ backend: async () => 'nisso', runCli })
    await run.start(choice([only('default', { memories: true, conversations: 'all' }), only('dev', { memories: true, conversations: 'all' })]))
    await ended(run)
    expect(waits).toEqual([])
    for (const id of ['default', 'dev']) expect(resultOf(run, id).skipped).toContainEqual({ phase: 'memories', name: 'memories', reason: 'engineTooOld' })
    expect(resultOf(run, 'dev').done.conversations).toBe(3)
  })

  it('a second full run reports done 0 everywhere', async () => {
    const first = await full()
    expect(resultOf(first, 'dev').done).toEqual({ agents: 1, skills: 1, mcp: 1, schedules: 1, memories: 1, conversations: 3 })
    expect(calls).toContain('description dev-nisso: About dev')
    const before = [conversations.size, profiles.length, jobs.get('dev-nisso')!.length]
    const second = await full()
    for (const id of ['default', 'dev']) expect(Object.values(resultOf(second, id).done).every((n) => n === 0)).toBe(true)
    expect(resultOf(second, 'dev')).toMatchObject({ bot: 'dev-nisso', skipped: expect.arrayContaining([{ phase: 'agents', name: 'DEV', reason: 'exists' }, { phase: 'conversations', name: 'conversations', reason: 'exists', count: 3 }]) })
    expect([conversations.size, profiles.length, jobs.get('dev-nisso')!.length]).toEqual(before)
  })
})

it("'state' comes a few times a second at most, and the last one is the end", async () => {
  const seen: [number, ImportState][] = []
  const run = open({
    writers: fakes({
      writeConversations: async (d) => {
        for (let n = 0; n < 60; n++) (d.onProgress(n), await new Promise((r) => setTimeout(r, 10)))
        return { done: 60, skipped: [] }
      }
    })
  })
  run.on('state', (s: ImportState) => seen.push([Date.now(), s]))
  await run.start(choice([only('default', { conversations: 'all' })]))
  await vi.waitFor(() => expect(seen.at(-1)?.[1].status).toBe('done'), { timeout: 4000 })
  expect(seen.length).toBeLessThan(12)
  expect(seen.filter(([, s]) => s.phase === 'conversations').map(([, s]) => s.total)).not.toContain(1)
  expect(seen.some(([, s]) => s.phase === 'conversations' && s.done > 0 && s.total === 3)).toBe(true)
})

describe('review round 1', () => {
  const never = () => new Promise<never>(() => {})
  const known: Writers['writeAgent'] = async (_d, _s, a) => ({ bot: a.main ? 'default' : `${a.id}-nisso`, created: false, warnings: [] })
  /** A new start of the app, with the same files. */
  const resumed = async (o: Partial<RunDeps>) => {
    const run = open(o)
    await run.resume()
    await ended(run)
    return run
  }
  const quickly = async (p: Promise<unknown>) => {
    const began = Date.now()
    await p
    expect(Date.now() - began).toBeLessThan(1_900)
  }

  it('a quit while an agent is written keeps what its writer said', async () => {
    const base = fakes()
    const run = open({ writers: fakes({ writeAgent: async (...a) => {
      const r = await base.writeAgent(...a)
      void run.stop()
      return { ...r, warnings: ['routine', 'toolset:web'] }
    } }) })
    await run.start(choice([only('dev'), only('default')]))
    await run.stop()
    expect(journal().finished).toEqual(['dev/agents'])
    const next = await resumed({ writers: fakes({ writeAgent: known }) })
    expect(resultOf(next, 'dev')).toMatchObject({ done: { agents: 1 }, skipped: [], warnings: [{ code: 'routine' }, { code: 'toolset', detail: 'web' }] })
  })

  it('a quit while the schedules are written keeps what its writer said', async () => {
    const report: WriterReport = { done: 1, skipped: [{ name: 'Morning', reason: 'needsKeys', missing: ['A'] }, { name: 'B', reason: 'unreadable' }] }
    const run = open({ writers: fakes({ writeSchedules: async () => (void run.stop(), report) }) })
    await run.start(choice([only('default', { schedules: true }), only('dev', { schedules: true })]))
    await vi.waitFor(() => expect(journal().finished).toContain('default/schedules'))
    await run.stop()
    const next = await resumed({ writers: fakes({ writeSchedules: async () => ({ done: 0, skipped: [{ name: 'Morning', reason: 'exists' }] }) }) })
    expect(resultOf(next, 'default')).toMatchObject({ done: { schedules: 1 }, skipped: report.skipped })
    expect(resultOf(next, 'dev').done.schedules).toBe(0)
  })

  it('a bot that was made right before a crash counts as made by this run', async () => {
    const base = fakes()
    const made = vi.fn()
    void open({ writers: fakes({ writeAgent: async (...a) => (await base.writeAgent(...a), made(), never()) }) }).start(choice([only('dev')]))
    await vi.waitFor(() => expect(made).toHaveBeenCalled())
    const next = await resumed({ writers: fakes({ writeAgent: known }) })
    expect(resultOf(next, 'dev')).toMatchObject({ bot: 'dev-nisso', done: { agents: 1 }, skipped: [] })
  })

  it('the tries are counted by what went wrong', async () => {
    const codes = [...Array<string>(9).fill('importer.diskFull'), ...Array<string>(7).fill('importer.conversationsFailed')]
    const run = await full(choice([only('default', { conversations: 'all' })]), {
      writers: fakes({ writeConversations: async () => {
        const code = codes.shift()
        if (code) throw new WriterStopped(code, { done: 0, skipped: [] })
        return { done: 1, skipped: [] }
      } })
    })
    expect(resultOf(run, 'default')).toMatchObject({ done: { conversations: 1 }, skipped: [] })
  })

  it('a writer that brings the engine down is given up after three falls without progress', async () => {
    const tries: unknown[] = []
    wait = async () => (tries.push(journal().tries), void (up = true))
    const run = await full(choice([only('default', { mcp: ['a'], conversations: 'all' }), only('dev', { conversations: 'all' })]), {
      writers: fakes({
        writeMcp: async () => (calls.push('mcp'), (up = false), { done: 1, skipped: [{ name: 'a', reason: 'failed' }] }),
        writeConversations: async (_d, _file, bot) => {
          if (bot !== 'default') return { done: 3, skipped: [] }
          calls.push('conversations')
          // The first two get further than before.
          const done = Math.min(calls.filter((c) => c === 'conversations').length, 3)
          up = false
          throw new WriterStopped('importer.conversationsFailed', { done, skipped: [] })
        }
      })
    })
    expect(calls.filter((c) => c === 'mcp' || c === 'conversations')).toEqual([...Array(3).fill('mcp'), ...Array(5).fill('conversations')])
    expect(tries[1]).toEqual({ 'default/mcp': { passed: 2, counts: { 'importer.engineFell': 2 } } })
    expect(resultOf(run, 'default').skipped).toEqual([{ phase: 'mcp', name: 'a', reason: 'failed' }, { phase: 'conversations', name: 'conversations', reason: 'failed' }])
    expect(resultOf(run, 'dev').done.conversations).toBe(3)
  })

  it('one conversation that brings the engine down costs only itself', async () => {
    beforeImport = (ids) => {
      if (!ids.includes('default-1')) return
      up = false
      throw new ServerUnreachableError()
    }
    wait = async () => void (up = true)
    const run = await full(choice([only('default', { conversations: 'all' }), only('dev', { conversations: 'all' })]))
    expect(resultOf(run, 'default')).toMatchObject({ done: { conversations: 2 }, skipped: [{ name: 'Talk default 1', reason: 'failed' }] })
    expect(resultOf(run, 'dev').done.conversations).toBe(3)
    expect(conversations.size).toBe(5)
  })

  it('what failed on a new bot while the engine restarted is done again, and only then told', async () => {
    const base = fakes()
    const asked: unknown[] = []
    const run = await full(choice([only('dev'), only('third')]), {
      helper: { ...helper, scan: async () => [agent('dev'), agent('third')] },
      writers: fakes({ writeAgent: async (...a) => {
        asked.push([a[2].id, a[0].finishes])
        const r = await base.writeAgent(...a)
        if (a[2].id === 'third') return { ...r, warnings: ['access'] }
        return { ...r, warnings: asked.length === 1 ? ['soul', 'profile', 'toolset:web'] : ['toolset:web'] }
      } })
    })
    expect(asked).toEqual([['dev', true], ['dev', true], ['third', true], ['third', true]])
    expect(resultOf(run, 'dev').warnings.map((w) => w.code)).toEqual(['toolset', 'profile'])
    expect(resultOf(run, 'third').warnings.map((w) => w.code)).toEqual(['access'])
    expect(resultOf(run, 'dev').done.agents).toBe(1)
    // A bot that an earlier run made is left alone.
    asked.length = 0
    await full(choice([only('dev')]), { writers: fakes({ writeAgent: async (...a) => (asked.push([a[2].id, a[0].finishes]), base.writeAgent(...a)) }) })
    expect(asked).toEqual([['dev', false]])
  })

  it('a move that holds other files back does not keep a cancel from the journal', async () => {
    const run = open({ writers: fakes({ writeSkills: async () => ((thaw = freezeStateFiles([join(userData, 'prefs.json')])), { done: 1, skipped: [], renames: {} }) }) })
    let thaw = () => {}
    wait = untilWoken
    try {
      await run.start(choice())
      await waiting(run, 'importer.moving')
      expect(journal().finished).toContain('default/skills')
      await run.cancel()
      expect(journal().status).toBe('cancelled')
    } finally {
      thaw()
    }
  })

  it('a cancelled run does not come back when the disk has no room to say so', async () => {
    const file = new StateFile(journalFile())
    const write = file.write.bind(file)
    const run = open({ journal: file, writers: fakes({ writeSkills: async () => {
      file.write = () => { throw Object.assign(new Error('full'), { code: 'ENOSPC' }) }
      void run.cancel()
      return { done: 1, skipped: [], renames: {} }
    } }) })
    await run.start(choice())
    await ended(run)
    expect(run.state().status).toBe('cancelled')
    expect(fs.existsSync(journalFile())).toBe(false)
    expect(open().state().status).toBe('idle')
    file.write = write
  })

  it.each(['cancel', 'stop'] as const)('%s during the look at the engine does not wait for the memory', async (how) => {
    let ending: Promise<unknown> | null = null
    const run = open({
      writers: fakes(),
      backend: never,
      engineUp: async () => {
        if (run.state().phase === 'memories') ending ??= run[how]()
        return true
      }
    })
    await run.start(choice([only('default', { memories: true })]))
    await vi.waitFor(() => expect(ending).not.toBeNull())
    await quickly(ending!)
  })

  const hangs: [string, () => Partial<RunDeps>][] = [
    ['the engine is asked', () => ({ engineUp: never })],
    ['the engine is away', () => ({ engineUp: async () => false, wait: undefined })],
    ['the free space is asked', () => ({ freeSpace: never })],
    ['the source is staged', () => ({ helper: { ...helper, stage: never } })],
    ['conversations are read', () => ({ helper: { ...helper, sessions: never } })],
    ['the memory is not chosen', () => ({ backend: never })],
    ...(['writeAgent', 'writeSkills', 'writeMcp', 'writeSchedules', 'writeTasks', 'writeMemories', 'writeConversations'] as const).map((w): [string, () => Partial<RunDeps>] => [`${w} works`, () => ({ writers: fakes({ [w]: never }) })])
  ]
  it.each(hangs)('stop() settles soon while %s', async (_what, o) => {
    const run = open({ writers: fakes(), ...o() })
    void run.start(choice([choose('default')])).catch(() => {})
    await new Promise((r) => setTimeout(r, 60))
    expect(run.state().status).toMatch(/running|waiting/)
    await quickly(run.stop())
    runs.length = 0 // a second stop would wait as long again
  })

  it('stays waiting until the engine is up', async () => {
    const busy: boolean[] = []
    up = false
    const run = open({ writers: fakes(), engineUp: async () => (busy.push(run.busy()), busy.length > 5) })
    await run.start(choice())
    await ended(run)
    expect(busy.slice(1, 6)).toEqual([false, false, false, false, false])
  })

  it('after stop() nothing begins any more', async () => {
    const run = open({ writers: fakes({ writeSkills: async () => (void run.stop(), Promise.reject(new Error('cut off'))) }) })
    await run.start(choice())
    await run.stop()
    calls = []
    await run.resume()
    await new Promise((r) => setTimeout(r, 20))
    expect([calls, run.busy(), journal().status]).toEqual([[], false, 'running'])
    const idle = open({ journal: new StateFile(join(userData, 'other.json')) })
    await idle.stop()
    expect(await codeOf(idle.start(choice()))).toBe('importer.cancelled')
  })

  it('an unexpected error costs one phase, not the run', async () => {
    const run = await full(choice([only('default', { mcp: ['files'], schedules: true })]), {
      wait: () => {
        throw new Error(SECRET)
      },
      writers: fakes({ writeMcp: async () => { throw new EngineHttpError(503, '') } })
    })
    expect(run.state().status).toBe('done')
    expect(resultOf(run, 'default')).toMatchObject({ done: { schedules: 1 }, skipped: [{ phase: 'mcp', name: 'mcp', reason: 'failed' }] })
    expect(JSON.stringify(log.mock.calls)).not.toContain(SECRET)
  })

  it.each([['ENOSPC', 'importer.diskFull'], ['EACCES', 'importer.notStarted']])('a journal that cannot be written (%s) refuses the run', async (code, localized) => {
    const file = new StateFile(journalFile())
    file.write = () => { throw Object.assign(new Error(userData), { code }) }
    const run = open({ writers: fakes(), journal: file })
    expect(await codeOf(run.start(choice()))).toBe(localized)
    expect([run.state().status, staged()]).toEqual(['idle', []])
  })

  it('a writer whose engine came back before it was done is repeated', async () => {
    const run = await full(choice([only('default', { mcp: ['a'] }), only('dev', { mcp: ['a'] })]), {
      writers: fakes({ writeMcp: async (_d, _stage, bot) => {
        calls.push(`try ${bot}`)
        // The engine restarts each time for one bot, and the first time only for the other.
        if (bot !== 'default' && calls.includes('back')) return { done: 1, skipped: [] }
        if (bot !== 'default') calls.push('back')
        starts++
        return { done: 0, skipped: [{ name: 'a', reason: 'failed' }] }
      } })
    })
    expect(calls.filter((c) => c.startsWith('try'))).toEqual(['try default', 'try default', 'try default', 'try dev-nisso', 'try dev-nisso'])
    expect([resultOf(run, 'default').skipped, resultOf(run, 'dev').skipped]).toEqual([[{ phase: 'mcp', name: 'a', reason: 'failed' }], []])
  })

  it('a restart that the app makes is not taken for a fall: the writer is repeated as often as it takes', async () => {
    let tries = 0
    const skipped = [{ name: 'a', reason: 'failed' as const }]
    const restart = () => (starts++, stops++)
    const run = await full(choice([only('dev', { mcp: ['a'], schedules: true })]), {
      writers: fakes({
        writeMcp: async () => (++tries <= 5 ? (restart(), { done: 0, skipped }) : { done: 1, skipped: [] }),
        writeSchedules: async () => {
          // On its way down it still looks up.
          if (++tries <= 11) throw (stops++, new EngineHttpError(404, ''))
          return { done: 1, skipped: [] }
        }
      })
    })
    expect(tries).toBe(12)
    expect(resultOf(run, 'dev')).toMatchObject({ done: { mcp: 1, schedules: 1 }, skipped: [] })
  })

  it('a move of the home refuses a run, and one that is under way waits', async () => {
    let thaw = freezeStateFiles([`${userData}/`])
    try {
      expect(await codeOf(open({ writers: fakes() }).start(choice()))).toBe('importer.moving')
      expect(fs.existsSync(journalFile())).toBe(false)
      thaw()
      wait = () => new Promise((r) => setTimeout(r, 5))
      const run = open({ writers: fakes({ writeConversations: async () => ((thaw = freezeStateFiles([`${userData}/`])), { done: 1, skipped: [] }) }) })
      await run.start(choice([only('default', { conversations: 'all' })]))
      await waiting(run, 'importer.moving')
      expect([run.busy(), journal().status]).toEqual([false, 'running'])
      thaw()
      await ended(run)
      expect(journal()).toMatchObject({ status: 'done', finished: ['default/agents', 'default/conversations'] })
    } finally {
      thaw()
    }
  })
})

it('the last scan counts for its source only', async () => {
  const run = open({ writers: fakes() })
  await run.scan(source)
  expect(await run.agentsOf(source)).toBe(scanned)
  expect(calls).toEqual(['scan'])
  await run.agentsOf({ ...source, path: `${source.path}-2` })
  await run.agentsOf({ ...source, path: `${source.path}-2` })
  expect(calls).toEqual(['scan', 'scan'])
})

describe('a bot that the run fills', () => {
  const map = () => createBotMap(new StateFile(join(userData, 'import-bots.json')))
  const rename = (run: ImportRun, from: string, to: string, before: () => unknown = () => {}) =>
    run.changeBot(from, async () => {
      await before()
      fs.renameSync(dirOf(from), dirOf(to))
      map().rename(from, to)
      return to
    })
  const remove = (run: ImportRun, bot: string) => run.changeBot(bot, async () => fs.rmSync(dirOf(bot), { recursive: true }))
  const memoriesOnly = () => choice([only('dev', { memories: true })])

  it('is neither renamed nor deleted while its memories come, so all of them are in one folder', async () => {
    const stage: ImportHelper['stage'] = async (s, id, out, ...rest) => {
      const report = await helper.stage(s, id, out, ...rest)
      fs.writeFileSync(join(out, 'memories/entries.jsonl'), Array.from({ length: 300 }, (_, i) => `${JSON.stringify({ content: `Fact ${i}`, file: 'MEMORY.md' })}\n`).join(''))
      return report
    }
    const codes: unknown[] = []
    const run: ImportRun = open({
      helper: { ...helper, stage },
      backend: async () => 'nisso',
      // The real one makes a home that is not there, too.
      runCli: async (args) => {
        const of = (name: string) => args[args.indexOf(name) + 1]
        fs.mkdirSync(of('--home'), { recursive: true })
        fs.appendFileSync(join(of('--home'), 'facts'), `${fs.readFileSync(of('--jsonl'), 'utf8')}\n`)
        codes.push(await codeOf(rename(run, 'dev-nisso', 'coder')), await codeOf(remove(run, 'dev-nisso')))
        return { code: 0, stdout: '{"ok":true,"refused":[]}' }
      }
    })
    await run.start(memoriesOnly())
    await ended(run)
    expect(codes.length).toBeGreaterThan(2)
    expect(new Set(codes)).toEqual(new Set(['importer.botInUse']))
    expect(fs.readdirSync(join(layout.home, 'profiles'))).toEqual(['dev-nisso'])
    expect(fs.readFileSync(join(dirOf('dev-nisso'), 'facts'), 'utf8').trim().split('\n')).toHaveLength(300)
    expect(resultOf(run, 'dev')).toMatchObject({ bot: 'dev-nisso', done: { memories: 300 }, skipped: [] })
  })

  it('also not while the run waits, or before it goes on at the next start of the app', async () => {
    wait = untilWoken
    const first = open({ writers: fakes({ writeMemories: async () => ((up = false), Promise.reject(new ServerUnreachableError())) }) })
    await first.start(memoriesOnly())
    await waiting(first, 'importer.engineAway')
    expect(await codeOf(rename(first, 'dev-nisso', 'coder'))).toBe('importer.botInUse')
    await first.stop()
    const next = open({ writers: fakes() })
    expect(await codeOf(rename(next, 'dev-nisso', 'coder'))).toBe('importer.botInUse')
    expect(await codeOf(remove(next, 'dev-nisso'))).toBe('importer.botInUse')
    up = true
    await next.resume()
    await ended(next)
    expect(resultOf(next, 'dev')).toMatchObject({ bot: 'dev-nisso', done: { memories: 1 } })
  })

  it('is free again once the run has ended or was stopped, and a later run finds it by its new name', async () => {
    const run = await full(choice([only('dev')]), { writers: fakes() })
    expect(await rename(run, 'dev-nisso', 'coder')).toBe('coder')
    wait = untilWoken
    up = false
    await Promise.race([run.start(memoriesOnly()), waiting(run, 'importer.engineAway')])
    expect(await codeOf(rename(run, 'coder', 'other'))).toBe('importer.botInUse')
    await run.cancel()
    expect(await rename(run, 'coder', 'other')).toBe('other')
    expect(map().get(source, 'dev')).toBe('other')
  })

  it('another bot, and the shown name of the main one, change at once', async () => {
    make('scout')
    let write: (() => void) | undefined
    const run = open({ writers: fakes({ writeMemories: () => new Promise((resolve) => (write = () => resolve({ done: 1, skipped: [] }))) }) })
    await run.start(choice([only('default', { memories: true }), only('dev')]))
    await vi.waitFor(() => expect(write).toBeDefined())
    expect(await rename(run, 'scout', 'ranger')).toBe('ranger')
    expect(await run.changeBot('default', async () => 'Bob')).toBe('Bob')
    write!()
    await ended(run)
  })

  it('a change that is under way is over before a run looks for the bot', async () => {
    const run = await full(choice([only('dev')]), {
      writers: fakes({
        writeAgent: async (d, s, a) => {
          const bot = d.map.get(s, a.id) ?? 'dev-nisso'
          if (!fs.existsSync(dirOf(bot))) make(bot)
          d.map.set(s, a.id, bot)
          return { bot, created: false, warnings: [] }
        }
      })
    })
    let go: () => void = () => {}
    const renamed = rename(run, 'dev-nisso', 'coder', () => new Promise<void>((resolve) => (go = resolve)))
    const started = run.start(memoriesOnly())
    await new Promise((r) => setTimeout(r, 20))
    expect(journal().status).toBe('done') // still that of the first run
    go()
    expect(await renamed).toBe('coder')
    await started
    await ended(run)
    expect(resultOf(run, 'dev')).toMatchObject({ bot: 'coder', done: { memories: 1 } })
    expect(fs.existsSync(dirOf('dev-nisso'))).toBe(false)
  })

  it('a change that fails holds no run up', async () => {
    const run = open({ writers: fakes() })
    const failed = run.changeBot('dev-nisso', () => new Promise((_resolve, reject) => setTimeout(() => reject(new Error('taken')), 10)))
    const started = run.start(choice([only('dev')]))
    await expect(failed).rejects.toThrow('taken')
    await started
    await ended(run)
  })

  it('a pass of the sync waits for the end of a run, also of one that waits or was cut off', async () => {
    const pass = vi.fn(async () => 'passed')
    wait = untilWoken
    const first = open({ writers: fakes({ writeMemories: async () => ((up = false), Promise.reject(new ServerUnreachableError())) }) })
    expect(await first.betweenRuns(pass)).toBe('passed')
    const started = first.start(memoriesOnly())
    expect(await first.betweenRuns(pass)).toBeNull()
    await started
    await waiting(first, 'importer.engineAway')
    expect(await first.betweenRuns(pass)).toBeNull()
    await first.stop()
    const next = open({ writers: fakes() })
    expect(await next.betweenRuns(pass)).toBeNull()
    expect(pass).toHaveBeenCalledTimes(1)
    up = true
    await next.resume()
    await ended(next)
    expect(await next.betweenRuns(pass)).toBe('passed')
  })

  it('a run does not start in the middle of a pass', async () => {
    const run = open({ writers: fakes() })
    let go: () => void = () => {}
    const pass = run.betweenRuns(() => new Promise<void>((resolve) => (go = resolve)))
    const started = run.start(memoriesOnly())
    await new Promise((r) => setTimeout(r, 20))
    expect(fs.existsSync(journalFile())).toBe(false)
    go()
    await pass
    await started
    await ended(run)
    await expect(run.betweenRuns(() => Promise.reject(new Error('away')))).rejects.toThrow('away')
  })

  it('a run that still reads the source has its bots already', async () => {
    await full(choice([only('dev')]), { writers: fakes() })
    let read: () => void = () => {}
    const scan = () => new Promise<ImportAgent[]>((resolve) => (read = () => resolve(scanned)))
    const run = open({ writers: fakes(), helper: { ...helper, scan } })
    const started = run.start(choice([only('dev')]))
    expect(await codeOf(rename(run, 'dev-nisso', 'coder'))).toBe('importer.botInUse')
    await vi.waitFor(() => (read(), expect(run.state().result).not.toBeNull()))
    await started
    await ended(run)
  })
})
