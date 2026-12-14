// @vitest-environment node
import fs from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { parse, stringify } from 'yaml'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { APP_NAMES } from '../../shared/coexist'
import { PREDECESSOR_APP_MCP } from '../../shared/legacy-names'
import { isolateHome, tempUserData } from '../engine/fixtures'
import { builtinLayout, type BuiltinLayout } from '../engine/paths'
import { writeMcp, writeSchedules, writeTelegram } from './write-settings'

const BOT = 'dev-nisso'
let layout: BuiltinLayout
let stage: string
const stageFile = (rel: string, v: unknown) => {
  fs.mkdirSync(dirname(join(stage, rel)), { recursive: true })
  fs.writeFileSync(join(stage, rel), typeof v === 'string' ? v : JSON.stringify(v))
}
beforeEach(() => {
  isolateHome()
  layout = builtinLayout(tempUserData())
  stage = join(layout.importDir, 'run', 'dev')
  fs.mkdirSync(stage, { recursive: true })
  fs.mkdirSync(join(layout.home, 'profiles', BOT), { recursive: true })
})

describe('writeMcp', () => {
  type Entry = Record<string, any>
  const file = () => join(layout.home, 'profiles', BOT, 'config.yaml')
  const servers = (): Record<string, Entry> => parse(fs.readFileSync(file(), 'utf8')).mcp_servers
  const keep = (v: Record<string, Entry>) => fs.writeFileSync(file(), stringify({ mcp_servers: v }))
  /** `secrets`: the places that stay empty without the keys. */
  const setup = (staged: Record<string, unknown>, missing: Record<string, string[]> = {}, there: Record<string, Entry> = {}, o: { uses?: string[]; secrets?: Record<string, string[]>; keys?: boolean } = {}) => {
    stageFile('config.json', { name: 'Dev', description: '', toolsets: null, mcp_servers: staged, missing_keys: missing, secret_places: o.secrets ?? missing })
    keep(there)
    const admin = {
      mcpServers: vi.fn(async () => Object.entries(servers()).map(([name, e]) => ({ name, url: e.url ?? null, command: e.command ?? null, enabled: e.enabled !== false && !e.disabled }))),
      // As the engine does it: into what is there.
      addMcpServer: vi.fn(async (name: string, config: Entry, _bot?: string) => keep({ ...servers(), [name]: { ...servers()[name], ...config } }))
    }
    return { admin, d: { admin, layout, keys: !!o.keys, usesSourcePath: o.uses ?? [] } as never }
  }

  it('a server without its keys arrives with enabled false and reason needsKeys', async () => {
    const { admin, d } = setup(
      { gh: { command: 'gh', args: ['--token', null, '-v'], env: { GH: null, LOG: '1' }, enabled: true, disabled: false } },
      { gh: ['args.1', 'env.GH'] }
    )
    expect(await writeMcp(d, stage, BOT, ['gh'])).toEqual({ done: 1, skipped: [{ name: 'gh', reason: 'needsKeys', missing: ['args.1', 'env.GH'] }], warnings: [] })
    expect(admin.addMcpServer).toHaveBeenCalledWith('gh', { command: 'gh', args: ['--token', '-v'], env: { LOG: '1' }, enabled: false }, BOT)
  })

  it('with all its values it stays as it was, on or off', async () => {
    const on = { url: 'https://x', headers: { 'X-Key': 'k' } }
    const off = { command: 'y', enabled: false }
    const { admin, d } = setup({ on, off })
    expect(await writeMcp(d, stage, BOT, ['on', 'off'])).toMatchObject({ done: 2, skipped: [] })
    expect(admin.addMcpServer.mock.calls).toEqual([['on', on, BOT], ['off', off, BOT]])
  })

  it("Nisso's own entries (APP_NAMES.appMcp and …-goals) are skipped", async () => {
    const own = [APP_NAMES.appMcp, PREDECESSOR_APP_MCP]
    const { admin, d } = setup(Object.fromEntries(own.map((n) => [n, { url: 'http://127.0.0.1/mcp/s' }])))
    expect(await writeMcp(d, stage, BOT, own)).toEqual({ done: 0, skipped: own.map((name) => ({ name, reason: 'ownKept' })), warnings: [] })
    expect(admin.addMcpServer).not.toHaveBeenCalled()
  })

  it('an existing server name is left alone', async () => {
    const { admin, d } = setup({ gh: { command: 'npx', args: ['old'] }, new: { command: 'n' } }, {}, { gh: { command: 'npx', args: ['mine'] } })
    expect(await writeMcp(d, stage, BOT, ['gh', 'new'])).toMatchObject({ done: 1, skipped: [{ name: 'gh', reason: 'ownKept' }] })
    expect(admin.addMcpServer).toHaveBeenCalledTimes(1)
    expect(await writeMcp(d, stage, BOT, ['gh', 'new'])).toMatchObject({ done: 0, skipped: [{ name: 'gh', reason: 'ownKept' }, { name: 'new', reason: 'exists' }] })
  })

  it('warns of a server that needs the old folder', async () => {
    const { d } = setup({ a: { command: '/old/x' }, b: { command: 'b' } }, {}, {}, { uses: ['a'] })
    expect((await writeMcp(d, stage, BOT, ['a', 'b'])).warnings).toEqual([{ name: 'a', code: 'usesSourcePath' }])
  })

  it('says again what a run cut off could not, for a server that is the one of the stage', async () => {
    const { d } = setup(
      { a: { command: '/old/x', env: { A: null } }, b: { url: 'https://x', headers: { K: null } }, c: { command: '/old/y' } },
      { a: ['env.A'], b: ['headers.K'] },
      { a: { command: '/old/x', env: { A: 'mine' } }, b: { url: 'https://x', headers: {}, enabled: false }, c: { command: 'mine', enabled: false } },
      { uses: ['a', 'c'] }
    )
    expect(await writeMcp(d, stage, BOT, ['a', 'b', 'c'])).toEqual({
      done: 0,
      skipped: [{ name: 'a', reason: 'exists' }, { name: 'b', reason: 'exists' }, { name: 'b', reason: 'needsKeys', missing: ['headers.K'] }, { name: 'c', reason: 'ownKept' }],
      warnings: [{ name: 'a', code: 'usesSourcePath' }]
    })
  })

  describe('a server that came without its keys, when the keys are ticked the next time', () => {
    const KEY = 'sk-very-secret'
    const full = { command: 'gh', args: ['--token', KEY, '-v'], env: { GH: KEY, LOG: '1' } }
    const bare = { command: 'gh', args: ['--token', '-v'], env: { LOG: '1' }, enabled: false }
    const secrets = { gh: ['args.1', 'env.GH'] }
    const again = (staged: Entry, own: Entry, missing: Record<string, string[]> = {}) => setup({ gh: staged }, missing, { gh: own }, { keys: true, secrets })

    it('gets them, and is on or off as a first import with the keys would leave it', async () => {
      for (const [staged, own, isOn] of [[full, bare, true], [{ ...full, enabled: false }, bare, false], [{ ...full, disabled: true }, bare, false], [full, { ...bare, enabled: true }, true], [{ ...full, enabled: false }, { ...bare, enabled: true }, true]] as const) {
        const { admin, d } = again(staged, own)
        const r = await writeMcp(d, stage, BOT, ['gh'])
        expect(r).toEqual({ done: 1, skipped: [], warnings: [] })
        expect(JSON.stringify(r)).not.toContain(KEY)
        expect(servers().gh).toMatchObject(full)
        expect((await admin.mcpServers())[0].enabled).toBe(isOn)
        // And then it is simply there.
        expect(await writeMcp(d, stage, BOT, ['gh'])).toEqual({ done: 0, skipped: [{ name: 'gh', reason: 'exists' }], warnings: [] })
      }
    })

    it('does the same after a first import of its own', async () => {
      const first = setup({ gh: { ...full, args: ['--token', null, '-v'], env: { GH: null, LOG: '1' } } }, secrets)
      expect(await writeMcp(first.d, stage, BOT, ['gh'])).toMatchObject({ done: 1, skipped: [{ reason: 'needsKeys' }] })
      const { d } = again(full, servers().gh)
      expect(await writeMcp(d, stage, BOT, ['gh'])).toEqual({ done: 1, skipped: [], warnings: [] })
      expect(servers().gh).toEqual({ ...full, enabled: true })
    })

    it('is never touched when the user changed anything else', async () => {
      for (const own of [{ ...bare, env: { LOG: '2' } }, { ...bare, env: {} }, { ...bare, args: ['--token', 'other', '-v'] }, { ...bare, timeout: 5 }, { ...bare, command: 'mine' }, { ...bare, env: { GH: 'my own', LOG: '1' } }]) {
        const { admin, d } = again(full, own)
        expect(await writeMcp(d, stage, BOT, ['gh'])).toEqual({ done: 0, skipped: [{ name: 'gh', reason: 'ownKept' }], warnings: [] })
        expect(admin.addMcpServer).not.toHaveBeenCalled()
      }
    })

    it('stays off, and says so, while one of them is missing in the old assistant too', async () => {
      const staged = { ...full, args: ['--token', null, '-v'] }
      const { d } = again(staged, bare, { gh: ['args.1'] })
      expect(await writeMcp(d, stage, BOT, ['gh'])).toEqual({ done: 1, skipped: [{ name: 'gh', reason: 'needsKeys', missing: ['args.1'] }], warnings: [] })
      expect(servers().gh).toMatchObject({ env: { GH: KEY }, enabled: false })
      const none = again({ ...staged, env: { GH: null, LOG: '1' } }, bare, secrets)
      expect(await writeMcp(none.d, stage, BOT, ['gh'])).toEqual({ done: 0, skipped: [{ name: 'gh', reason: 'exists' }, { name: 'gh', reason: 'needsKeys', missing: secrets.gh }], warnings: [] })
      expect(none.admin.addMcpServer).not.toHaveBeenCalled()
    })

    it('is left alone without the tick, and a write that fails shows no key', async () => {
      const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const without = setup({ gh: { ...full, args: ['--token', null, '-v'], env: { GH: null, LOG: '1' } } }, secrets, { gh: bare })
      expect(await writeMcp(without.d, stage, BOT, ['gh'])).toMatchObject({ done: 0, skipped: [{ reason: 'exists' }, { reason: 'needsKeys' }] })
      const { admin, d } = again(full, bare)
      admin.addMcpServer.mockRejectedValue(new Error(KEY))
      expect(await writeMcp(d, stage, BOT, ['gh'])).toEqual({ done: 0, skipped: [{ name: 'gh', reason: 'failed' }], warnings: [] })
      expect(JSON.stringify(log.mock.calls)).not.toContain(KEY)
      log.mockRestore()
    })
  })

  it('one that fails or is not in the stage does not stop the others', async () => {
    const { admin, d } = setup({ bad: { command: 'x' }, list: [], ok: { command: 'y' } })
    admin.addMcpServer.mockRejectedValueOnce(new Error('sk-secret'))
    expect(await writeMcp(d, stage, BOT, ['bad', 'gone', 'toString', 'list', 'ok'])).toEqual({
      done: 1,
      skipped: [{ name: 'bad', reason: 'failed' }, { name: 'gone', reason: 'unreadable' }, { name: 'toString', reason: 'unreadable' }, { name: 'list', reason: 'unreadable' }],
      warnings: []
    })
  })
})

describe('writeSchedules', () => {
  type Job = Record<string, any>
  const NOW = Date.parse('2026-12-12T10:00:00Z')
  const job = (over: Job = {}): Job => ({
    id: 'old1', name: 'Daily', prompt: 'Do it', schedule: { kind: 'cron', expr: '0 8 * * *', display: 'daily' }, repeat: { times: null, completed: 4 },
    enabled: true, state: 'scheduled', last_run_at: 'x', created_at: 'y', next_run_at: 'z', deliver: 'telegram:123', ...over
  })
  const setup = (jobs: Job[], over: Job = {}, there: Job[] = []) => {
    stageFile('cron.json', { jobs, missing_keys: {}, missing_scripts: [], ...over })
    const calls: string[] = []
    const list = [...there]
    const cron = {
      cronJobs: vi.fn(async () => list),
      cronCreate: vi.fn(async (i: Job, _bot?: string): Promise<Job> => {
        calls.push(`create ${i.name}`)
        const made: Job = { ...i, id: `new${list.length + 1}`, enabled: !i.paused, state: i.paused ? 'paused' : 'scheduled' }
        list.push(made)
        return made
      }),
      cronPause: vi.fn(async (id: string) => void calls.push(`pause ${id}`)),
      cronDelete: vi.fn(async (id: string) => void calls.push(`delete ${id}`)),
      cronUpdate: vi.fn(async (id: string, u: Job, _bot?: string) => Object.assign(list.find((j) => j.id === id)!, u))
    }
    return { cron, calls, list, d: { cron, layout, now: () => NOW, sourcePath: join(layout.root, 'old-install'), skillNames: { notes: 'notes-imported' } } as never }
  }
  const scripts = () => join(layout.home, 'profiles', BOT, 'scripts')

  it('a job is created and paused before the next one; when pausing fails the job is deleted', async () => {
    const { cron, calls, d } = setup([job({ id: 'a', name: 'A' }), job({ id: 'b', name: 'B' }), job({ id: 'c', name: 'C' })])
    // An engine that takes no notice of `paused`.
    cron.cronCreate.mockImplementation(async (i) => {
      calls.push(`create ${i.name}`)
      return { ...i, id: `new${i.name}`, enabled: true, state: 'scheduled' }
    })
    cron.cronPause.mockImplementation(async (id) => {
      calls.push(`pause ${id}`)
      if (id === 'newB') throw new Error('no')
    })
    expect(await writeSchedules(d, stage, BOT)).toEqual({ done: 2, skipped: [{ name: 'B', reason: 'failed' }], warnings: [] })
    expect(calls).toEqual(['create A', 'pause newA', 'create B', 'pause newB', 'delete newB', 'create C', 'pause newC'])
  })

  it('a job that can be neither paused nor deleted is named', async () => {
    const { cron, d } = setup([job()])
    cron.cronCreate.mockResolvedValue({ id: 'n', enabled: true, state: 'scheduled' })
    cron.cronPause.mockRejectedValue(new Error('x'))
    cron.cronDelete.mockRejectedValue(new Error('x'))
    expect(await writeSchedules(d, stage, BOT)).toEqual({ done: 0, skipped: [{ name: 'Daily', reason: 'failed' }], warnings: [{ name: 'Daily', code: 'notPaused' }] })
  })

  it('is asked for paused, with everything the job had', async () => {
    const work = join(layout.root, 'work')
    fs.mkdirSync(work)
    const { cron, d } = setup([job({
      skills: ['a', 'b'], skill: 'a', timezone: 'Europe/Budapest', grace_minutes: 0, catch_up: false, wrap_response: false, workdir: work, no_agent: false,
      enabled_toolsets: [], repeat: { times: 5, completed: 2 }, failure_deliver: 'local', reasoning_effort: 'high', monitor_url: 'https://m', context_from: null
    })])
    expect(await writeSchedules(d, stage, BOT)).toEqual({ done: 1, skipped: [], warnings: [] })
    expect(cron.cronCreate).toHaveBeenCalledWith({
      paused: true, schedule: '0 8 * * *', name: 'Daily', prompt: 'Do it', deliver: 'telegram:123', repeat: 3, skills: ['a', 'b'], timezone: 'Europe/Budapest',
      grace_minutes: 0, catch_up: false, wrap_response: false, workdir: work, no_agent: false, enabled_toolsets: []
    }, BOT)
    expect(cron.cronUpdate.mock.calls.map((c) => c[1])).toEqual([{ failure_deliver: 'local' }, { reasoning_effort: 'high' }, { monitor_url: 'https://m' }])
    expect(cron.cronPause).not.toHaveBeenCalled()
  })

  it('writes every kind of schedule as the engine reads it', async () => {
    const { cron, d } = setup([
      job({ id: '1', name: '1', schedule: { kind: 'interval', minutes: 90, display: 'every 90m' } }),
      job({ id: '2', name: '2', schedule: { kind: 'once', run_at: '2026-12-13T08:00:00+01:00' }, repeat: { times: 1, completed: 0 } }),
      job({ id: '3', name: '3', schedule: { kind: 'moon' } })
    ])
    expect(await writeSchedules(d, stage, BOT)).toMatchObject({ done: 2, skipped: [{ name: '3', reason: 'unreadable' }] })
    expect(cron.cronCreate.mock.calls.map(([i]) => [i.schedule, i.repeat])).toEqual([['every 90m', undefined], ['2026-12-13T08:00:00+01:00', undefined]])
  })

  it('a job that already exists by name is skipped', async () => {
    const { cron, d } = setup([job(), job({ id: 'old2', name: 'Other' })], {}, [{ id: 'x', name: 'Daily', state: 'scheduled' }])
    expect(await writeSchedules(d, stage, BOT)).toMatchObject({ done: 1, skipped: [{ name: 'Daily', reason: 'ownKept' }] })
    expect(await writeSchedules(d, stage, BOT)).toMatchObject({ done: 0, skipped: [{ reason: 'ownKept' }, { name: 'Other', reason: 'exists' }] })
    expect(cron.cronCreate).toHaveBeenCalledTimes(1)
  })

  it('two jobs of one name both come, and a repeated run adds only what is missing', async () => {
    const { cron, list, d } = setup([job({ id: 'a' }), job({ id: 'b', prompt: 'Else' })])
    expect(await writeSchedules(d, stage, BOT)).toMatchObject({ done: 2 })
    list.pop()
    expect(await writeSchedules(d, stage, BOT)).toMatchObject({ done: 1, skipped: [{ name: 'Daily', reason: 'exists' }] })
    expect(cron.cronCreate.mock.calls.map(([i]) => i.prompt)).toEqual(['Do it', 'Else', 'Else'])
  })

  it('a run cut off between creating a job and its last settings adds them later', async () => {
    const { cron, d } = setup([job({ failure_deliver: 'local' })], {}, [{ id: 'x', name: 'Daily', prompt: 'Do it', state: 'paused', last_run_at: null }])
    expect(await writeSchedules(d, stage, BOT)).toEqual({ done: 0, skipped: [{ name: 'Daily', reason: 'exists' }], warnings: [] })
    expect(cron.cronUpdate).toHaveBeenCalledWith('x', { failure_deliver: 'local' }, BOT)
  })

  it('and says again what could not come', async () => {
    const old = join(layout.root, 'old-install')
    stageFile('scripts/a.py', `open("${old}/x")`)
    const { cron, d } = setup(
      [job({ model: 'm', custom: 'x', workdir: '/not/there', script: 'a.py', failure_deliver: 'local', monitor_url: null })],
      { missing_keys: { old1: ['monitor_url'] } },
      [{ id: 'x', name: 'Daily', prompt: 'Do it', state: 'paused', last_run_at: null }]
    )
    cron.cronUpdate.mockRejectedValueOnce(new Error('no'))
    expect(await writeSchedules(d, stage, BOT)).toEqual({
      done: 0,
      skipped: [{ name: 'Daily', reason: 'exists' }, { name: 'Daily', reason: 'needsKeys', missing: ['monitor_url'] }],
      warnings: [{ name: 'Daily', code: 'modelCleared' }, { name: 'Daily', code: 'fieldsDropped', detail: 'workdir, failure_deliver, custom' }, { name: 'Daily', code: 'usesSourcePath' }]
    })
    expect(cron.cronCreate).not.toHaveBeenCalled()
  })

  it('a job uses the new name of a skill that had to take one', async () => {
    const { cron, d } = setup([job({ skills: ['notes', 'other', 'toString'] }), job({ id: '2', name: 'B', skill: 'notes' })])
    await writeSchedules(d, stage, BOT)
    expect(cron.cronCreate.mock.calls.map(([i]) => i.skills)).toEqual([['notes-imported', 'other', 'toString'], ['notes-imported']])
  })

  it('a finished one-time job is not made again', async () => {
    const { cron, d } = setup([
      job({ id: '1', name: 'past', schedule: { kind: 'once', run_at: '2026-12-01T08:00:00Z' } }),
      job({ id: '2', name: 'completed', state: 'completed', enabled: false })
    ])
    expect(await writeSchedules(d, stage, BOT)).toEqual({ done: 0, skipped: [{ name: 'past', reason: 'filtered' }, { name: 'completed', reason: 'filtered' }], warnings: [] })
    expect(cron.cronCreate).not.toHaveBeenCalled()
  })

  it('jobs of the other assistant are only named', async () => {
    const { cron, d } = setup([], { importable: false, names: ['Morning', 'Evening'] })
    expect(await writeSchedules(d, stage, BOT)).toEqual({ done: 0, skipped: [{ name: 'Morning', reason: 'setUpAgain' }, { name: 'Evening', reason: 'setUpAgain' }], warnings: [] })
    expect(cron.cronJobs).not.toHaveBeenCalled()
  })

  it('the old model is cleared, and what cannot come is named without its value', async () => {
    const { cron, d } = setup([job({
      model: 'old-m', provider: 'old-p', base_url: 'https://old', workdir: '/not/there', deliver: 'bot-chat:scout,origin', origin: { platform: 'telegram', chat_id: '9' }, custom: 's3cret'
    })])
    expect((await writeSchedules(d, stage, BOT)).warnings).toEqual([{ name: 'Daily', code: 'modelCleared' }, { name: 'Daily', code: 'fieldsDropped', detail: 'workdir, deliver, origin, custom' }])
    expect(cron.cronCreate.mock.calls[0][0]).toEqual({ paused: true, schedule: '0 8 * * *', name: 'Daily', prompt: 'Do it', deliver: 'origin' })
  })

  it('a setting the engine refuses is named, and the job stays', async () => {
    const { cron, d } = setup([job({ interpreter: '/x/python', failure_deliver: 'local' })])
    cron.cronUpdate.mockRejectedValueOnce(new Error('s3cret'))
    expect(await writeSchedules(d, stage, BOT)).toEqual({ done: 1, skipped: [], warnings: [{ name: 'Daily', code: 'fieldsDropped', detail: 'failure_deliver' }] })
  })

  it('a job that reads another one’s result gets its new id, whatever the order', async () => {
    const { cron, d } = setup([job({ id: 'a', name: 'Reader', context_from: ['b', 'a', 'gone'] }), job({ id: 'b', name: 'Source' })])
    const r = await writeSchedules(d, stage, BOT)
    expect(cron.cronCreate.mock.calls.map(([i]) => [i.name, i.context_from])).toEqual([['Source', undefined], ['Reader', ['new1', 'self']]])
    expect(r.warnings).toEqual([{ name: 'Reader', code: 'fieldsDropped', detail: 'context_from' }])
  })

  it('jobs that wait for each other end too', async () => {
    const { d } = setup([job({ id: 'a', name: 'A', context_from: ['b'] }), job({ id: 'b', name: 'B', context_from: 'a' })])
    expect((await writeSchedules(d, stage, BOT)).done).toBe(2)
  })

  it('a job without a key is made, and the key named', async () => {
    const { d } = setup([job({ failure_deliver: null })], { missing_keys: { old1: ['failure_deliver'] } })
    expect(await writeSchedules(d, stage, BOT)).toEqual({ done: 1, skipped: [{ name: 'Daily', reason: 'needsKeys', missing: ['failure_deliver'] }], warnings: [] })
  })

  it('brings the scripts of its jobs, and leaves a different one of that name alone', async () => {
    stageFile('scripts/lib/a.py', 'print(1)')
    stageFile('scripts/b.sh', 'old')
    stageFile('scripts/m.py', 'm')
    fs.mkdirSync(scripts(), { recursive: true })
    fs.writeFileSync(join(scripts(), 'b.sh'), 'mine')
    fs.writeFileSync(join(scripts(), 'm.py'), 'm')
    const { cron, d } = setup([
      job({ id: '1', name: 'A', script: 'lib/a.py', monitor_script: 'm.py' }), job({ id: '2', name: 'B', script: 'b.sh' }), job({ id: '3', name: 'C', script: 'c.py' })
    ], { missing_scripts: [{ id: '3', name: 'C', script: 'c.py' }] })
    expect(await writeSchedules(d, stage, BOT)).toEqual({
      done: 1,
      skipped: [{ name: 'B (b.sh)', reason: 'ownKept' }, { name: 'C', reason: 'unreadable' }],
      warnings: []
    })
    expect(cron.cronCreate.mock.calls[0][0].script).toBe('lib/a.py')
    expect(fs.readFileSync(join(scripts(), 'lib/a.py'), 'utf8')).toBe('print(1)')
    expect(fs.readFileSync(join(scripts(), 'b.sh'), 'utf8')).toBe('mine')
    expect(fs.readdirSync(scripts()).sort()).toEqual(['b.sh', 'lib', 'm.py'])
  })

  it('names a job that still needs the old install, and rewrites nothing', async () => {
    const old = join(layout.root, 'old-install')
    fs.mkdirSync(join(old, 'work'), { recursive: true })
    stageFile('scripts/a.py', `open("${old}/x")`)
    stageFile('scripts/m.py', `open("${old}")`)
    stageFile('scripts/ok.py', `open("${old}-2/x"); open("/mnt${old}/x")`)
    const { cron, d } = setup([
      job({ id: '1', name: 'workdir', workdir: join(old, 'work') }), job({ id: '2', name: 'prompt', prompt: `Read ${old}/notes.md.` }),
      job({ id: '3', name: 'script', script: 'a.py' }), job({ id: '4', name: 'monitor', monitor_script: 'm.py' }),
      job({ id: '5', name: 'none', script: 'ok.py', prompt: `${old}.bak` }), job({ id: '6', name: 'full stop', prompt: `Look in ${old}.` })
    ])
    expect((await writeSchedules(d, stage, BOT)).warnings).toEqual(['workdir', 'prompt', 'script', 'monitor', 'full stop'].map((name) => ({ name, code: 'usesSourcePath' })))
    expect(cron.cronCreate.mock.calls[1][0].prompt).toBe(`Read ${old}/notes.md.`)
    expect(fs.readFileSync(join(scripts(), 'a.py'), 'utf8')).toBe(`open("${old}/x")`)
  })

  it('finds the old install through a link and in the home folder too', async () => {
    const old = join(layout.root, 'old-install')
    const link = join(layout.root, 'link')
    fs.mkdirSync(old)
    fs.symlinkSync(old, link)
    const warned = async (prompt: string, sourcePath: string) => {
      const { d } = setup([job({ prompt })])
      return (await writeSchedules({ ...(d as object), sourcePath } as never, stage, BOT)).warnings!.length
    }
    expect(await warned(`Read ${fs.realpathSync(old)}/x`, link)).toBe(1)
    for (const prompt of ['cat ~/old-home/x', 'cat "$HOME/old-home"', 'cat ${HOME}/old-home/x']) expect([prompt, await warned(prompt, join(homedir(), 'old-home/'))]).toEqual([prompt, 1])
  })

  it('a script name never leads out, in the stage or here', async () => {
    const away = join(layout.root, 'away')
    fs.mkdirSync(away)
    fs.writeFileSync(join(away, 'x.py'), 'away')
    stageFile('scripts/out/x.py', 'x')
    fs.symlinkSync(join(away, 'x.py'), join(stage, 'scripts/link.py'))
    fs.mkdirSync(scripts(), { recursive: true })
    fs.symlinkSync(away, join(scripts(), 'out'))
    const { cron, d } = setup(['../../x.py', '/etc/hosts', 'link.py', 'out/x.py'].map((script, i) => job({ id: String(i), name: `j${i}`, script })))
    const r = await writeSchedules(d, stage, BOT)
    expect([r.done, r.skipped.map((s) => s.reason)]).toEqual([0, ['unreadable', 'unreadable', 'unreadable', 'failed']])
    expect(cron.cronCreate).not.toHaveBeenCalled()
    expect(fs.readFileSync(join(away, 'x.py'), 'utf8')).toBe('away')
  })
})

describe('writeTelegram', () => {
  const ENV = { TELEGRAM_BOT_TOKEN: '1:t', TELEGRAM_ALLOWED_USERS: '5', TELEGRAM_HOME_CHANNEL: '5' }
  const setup = (env: Record<string, string | null>, set: string[] = [], missing: string[] = []) => {
    stageFile('telegram.json', { env, missing_keys: missing })
    const known = ['TELEGRAM_BOT_TOKEN', 'TELEGRAM_ALLOWED_USERS', 'TELEGRAM_HOME_CHANNEL']
    const admin = {
      messagingPlatforms: vi.fn(async () => [{ id: 'telegram', envVars: known.map((key) => ({ key, isSet: set.includes(key) })) }]),
      updatePlatform: vi.fn(async (_id: string, _update: object, _bot: string) => {}),
      testPlatform: vi.fn(),
      gatewayStart: vi.fn()
    }
    return { admin, d: { admin, layout } as never }
  }

  it('telegram is stored with enabled false and never tested or started', async () => {
    const { admin, d } = setup(ENV)
    expect(await writeTelegram(d, stage, BOT, true)).toEqual({ done: 1, skipped: [] })
    // Off first: a token alone would switch it on.
    expect(admin.updatePlatform.mock.calls).toEqual([['telegram', { enabled: false }, BOT], ['telegram', { enabled: false, env: ENV }, BOT]])
    expect(admin.testPlatform).not.toHaveBeenCalled()
    expect(admin.gatewayStart).not.toHaveBeenCalled()
  })

  it('a bot with a token of its own is left alone', async () => {
    const { admin, d } = setup(ENV, ['TELEGRAM_BOT_TOKEN'])
    expect(await writeTelegram(d, stage, BOT, true)).toEqual({ done: 0, skipped: [{ name: 'Telegram', reason: 'ownKept' }] })
    const env = join(layout.home, 'profiles', BOT, '.env')
    fs.writeFileSync(env, 'TELEGRAM_BOT_TOKEN=999:other\n')
    expect(await writeTelegram(d, stage, BOT, true)).toMatchObject({ skipped: [{ reason: 'ownKept' }] })
    // The one of the stage: an earlier import brought it.
    fs.writeFileSync(env, `A=b\nTELEGRAM_BOT_TOKEN="${ENV.TELEGRAM_BOT_TOKEN}"\n`)
    expect(await writeTelegram(d, stage, BOT, true)).toEqual({ done: 0, skipped: [{ name: 'Telegram', reason: 'exists' }] })
    expect(admin.updatePlatform).not.toHaveBeenCalled()
  })

  it('without the keys nothing is written', async () => {
    const { admin, d } = setup({ TELEGRAM_BOT_TOKEN: null, TELEGRAM_ALLOWED_USERS: '5' }, [], ['TELEGRAM_BOT_TOKEN'])
    for (const keys of [true, false]) expect(await writeTelegram(d, stage, BOT, keys)).toEqual({ done: 0, skipped: [{ name: 'Telegram', reason: 'needsKeys', missing: ['TELEGRAM_BOT_TOKEN'] }] })
    stageFile('telegram.json', { env: ENV, missing_keys: [] })
    expect((await writeTelegram(d, stage, BOT, false)).skipped).toEqual([{ name: 'Telegram', reason: 'needsKeys', missing: ['TELEGRAM_BOT_TOKEN'] }])
    expect(admin.updatePlatform).not.toHaveBeenCalled()
  })

  it('names a value that did not come with the token', async () => {
    const { d } = setup({ ...ENV, TELEGRAM_HOME_CHANNEL: null }, [], ['TELEGRAM_HOME_CHANNEL'])
    expect(await writeTelegram(d, stage, BOT, true)).toEqual({ done: 1, skipped: [{ name: 'Telegram', reason: 'needsKeys', missing: ['TELEGRAM_HOME_CHANNEL'] }] })
  })

  it('no bot, nothing to say', async () => {
    expect(await writeTelegram(setup({}).d, stage, BOT, true)).toEqual({ done: 0, skipped: [] })
  })

  it('names a setting that has no place here, keeps one that is set, and never shows the token', async () => {
    const { admin, d } = setup({ ...ENV, TELEGRAM_ALLOW_ALL_USERS: 'true' }, ['TELEGRAM_ALLOWED_USERS'])
    expect(await writeTelegram(d, stage, BOT, true)).toEqual({
      done: 1,
      skipped: [{ name: 'TELEGRAM_ALLOW_ALL_USERS', reason: 'noCounterpart' }],
      warnings: [{ name: 'Telegram', code: 'allowedUsersKept' }]
    })
    expect(admin.updatePlatform.mock.calls[1][1]).toEqual({ enabled: false, env: { TELEGRAM_BOT_TOKEN: '1:t', TELEGRAM_HOME_CHANNEL: '5' } })
    // Nothing to tell when the agent had no list.
    stageFile('telegram.json', { env: { TELEGRAM_BOT_TOKEN: '1:t' }, missing_keys: [] })
    expect(await writeTelegram(d, stage, BOT, true)).toEqual({ done: 1, skipped: [] })
    admin.updatePlatform.mockRejectedValue(new Error('1:t'))
    expect(await writeTelegram(d, stage, BOT, true)).toEqual({ done: 0, skipped: [{ name: 'Telegram', reason: 'failed' }] })
  })
})
