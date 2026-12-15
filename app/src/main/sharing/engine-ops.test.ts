// @vitest-environment node
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { disableExternalLogins, NISSO_MEMORY_AUX_TASKS, pinMemoryAuxModels } from '../engine/builtin-config'
import { isolateHome, tempUserData } from '../engine/fixtures'
import { builtinLayout, type BuiltinLayout } from '../engine/paths'
import { defaultEngineState, writeEngineState } from '../engine/state'
import { nissoDbPath } from '../memory/nisso-view'
import { createShareEngineOps, createShareSource, guestToolsMark, guestToolsMarked, guestToolsTurn, packKnowsHindsightShares, packKnowsSharing, parseEnv, shareProfiles, type EngineOpsDeps } from './engine-ops'
import type { RenderedShare } from './profile-files'

const ID = '0123456789abcdef'
const NAME = `share-${ID}`
const PACK = 'e-test-1'
const JAIL = 'hermes/plugins/nisso_jail'
const MEMORY = 'hermes/plugins/memory/nisso_memory'
const FILES: RenderedShare = {
  config: 'model: {}\n', env: 'KEY=value\n', soul: 'Kira', shareJson: '{"tools":["clarify"],"guestName":"Anna"}', jailJson: '{"folder":"/f"}'
}

let layout: BuiltinLayout
let home: string // the share's
let source: string
let engine: { mode: 'builtin' | 'external'; status: string; cli: ReturnType<typeof vi.fn> }
let http: { get: ReturnType<typeof vi.fn> }
let admin: { deleteProfile: ReturnType<typeof vi.fn>; toolsets: ReturnType<typeof vi.fn> }
let chat: { interruptProfile: ReturnType<typeof vi.fn> }
let run: ReturnType<typeof vi.fn>
let nissoCli: ReturnType<typeof vi.fn>
let deps: EngineOpsDeps

const put = (file: string, text = '') => {
  fs.mkdirSync(dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
}
const pack = (rel: string) => join(layout.runtime(PACK), rel)
const read = (name: string) => fs.readFileSync(join(home, name), 'utf8')
const mode = (name: string) => fs.statSync(join(home, name)).mode & 0o777
const ops = () => createShareEngineOps(deps)

let backend = 'nisso'
beforeEach(() => {
  isolateHome()
  layout = builtinLayout(tempUserData())
  home = join(layout.home, 'profiles', NAME)
  source = join(layout.home, 'profiles', 'kira')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(source, { recursive: true })
  put(pack('pack.json'), JSON.stringify({
    id: PACK, kind: 'core', hermes: { version: '0.23.6', commit: 'x', entry: 'hermes/bin/hermes', python: 'hermes/venv/bin/python3' },
    plugins: { nissoMemory: MEMORY, nissoJail: JAIL }, audit: { gatewayFleetIsolated: true }, updateMechanism: 'external'
  }))
  for (const f of [`${JAIL}/stop.py`, `${JAIL}/selftest.py`, `${JAIL}/rules.py`, `${MEMORY}/share.py`]) put(pack(f))
  writeEngineState(layout, { ...defaultEngineState(), core: { ...defaultEngineState().core, active: PACK } })
  engine = { mode: 'builtin', status: 'running', cli: vi.fn(async () => ({ code: 0, stdout: '', stderr: '' })) }
  http = { get: vi.fn() }
  admin = { deleteProfile: vi.fn(async () => fs.rmSync(home, { recursive: true })), toolsets: vi.fn(async () => []) }
  chat = { interruptProfile: vi.fn(async () => undefined) }
  run = vi.fn(async () => ({ code: 0, stdout: '' }))
  nissoCli = vi.fn(async () => ({ code: 0, stdout: '' }))
  backend = 'nisso'
  deps = { layout, memoryBackend: () => backend, engine: { mode: () => engine.mode, status: () => engine.status as never, cli: engine.cli }, http, admin, chat, run, nissoCli } as unknown as EngineOpsDeps
})

describe('profiles', () => {
  it('are made without any key of the owner', async () => {
    await ops().createProfile(NAME)
    expect(engine.cli).toHaveBeenCalledTimes(1)
    const [args, o] = engine.cli.mock.calls[0]
    expect(args).toEqual(['profile', 'create', NAME, '--no-alias', '--no-credentials'])
    // No plugins of the engine's choice, and more time than the engine itself takes (profile_provision_gateway.py: 300 s).
    expect(o).toMatchObject({ homeShim: true, env: { HERMES_DISABLE_LAZY_INSTALLS: '1' } })
    expect(o.timeoutMs).toBeGreaterThan(300_000)
  })
  it('that cannot be made say why', async () => {
    engine.cli.mockResolvedValue({ code: 1, stdout: '', stderr: 'a\nError: no room\n' })
    await expect(ops().createProfile(NAME)).rejects.toThrow('no room')
  })
  it('that the engine goes on changing are not used', async () => {
    engine.cli.mockResolvedValue({ code: 0, stdout: "Profile made\n⚠ default plugins: timed out after 120s; continuing in background\n", stderr: '' })
    await expect(ops().createProfile(NAME)).rejects.toThrow('default plugins')
  })
  it('are deleted; one that is not there is fine', async () => {
    await ops().deleteProfile(NAME)
    expect(admin.deleteProfile).toHaveBeenCalledWith(NAME)
    await ops().deleteProfile(NAME)
    expect(admin.deleteProfile).toHaveBeenCalledTimes(1)
  })
  it('that are still there afterwards are an error', async () => {
    admin.deleteProfile.mockResolvedValue(undefined)
    await expect(ops().deleteProfile(NAME)).rejects.toThrow()
  })
  it('of the user’s own engine are left alone', async () => {
    engine.mode = 'external'
    await expect(ops().createProfile(NAME)).rejects.toThrow('sharing.builtinOnly')
    await expect(ops().deleteProfile(NAME)).rejects.toThrow('sharing.builtinOnly')
    expect(engine.cli).not.toHaveBeenCalled()
    expect(admin.deleteProfile).not.toHaveBeenCalled()
  })
  it('that are no share’s are refused by everything', async () => {
    const o = ops()
    for (const name of ['kira', 'default', '../x', `share-${ID}/..`, `share-${ID}0`]) {
      for (const act of [() => o.createProfile(name), () => o.deleteProfile(name), () => o.writeFiles(name, FILES, source), () => o.lock(name), () => o.forgetKeys(name), () => o.configIntact(name), () => o.loaded(name), () => o.offeredToolsets(name), () => o.interruptTurns(name)]) {
        await expect(act()).rejects.toThrow('not a share')
      }
    }
    await expect(o.stopProcesses('nope')).rejects.toThrow('not a share')
    expect([run, http.get, engine.cli, admin.deleteProfile, admin.toolsets, chat.interruptProfile].flatMap((f) => f.mock.calls)).toEqual([])
  })
  it('on the disk are found', () => {
    for (const n of ['anna', 'share-anna', 'share-0000000000000000']) fs.mkdirSync(join(layout.home, 'profiles', n))
    put(join(layout.home, 'profiles', 'share-1111111111111111'))
    expect(shareProfiles(layout).sort()).toEqual(['share-0000000000000000', NAME])
    expect(shareProfiles(builtinLayout('/nowhere'))).toEqual([])
  })
})

describe('writeFiles', () => {
  it('writes all of them, for the user only', async () => {
    await ops().writeFiles(NAME, FILES, source)
    const names = { 'config.yaml': FILES.config, '.env': FILES.env, 'SOUL.md': FILES.soul, 'nisso-share.json': FILES.shareJson, 'nisso-jail.json': FILES.jailJson }
    for (const [name, text] of Object.entries(names)) {
      expect(read(name)).toBe(text)
      expect(mode(name)).toBe(0o600)
    }
    expect(fs.readdirSync(join(home, 'engine-cwd'))).toEqual([])
    expect(fs.readdirSync(home).sort()).toEqual(['.env', 'SOUL.md', 'config.yaml', 'engine-cwd', 'nisso-config.written', 'nisso-jail.json', 'nisso-share.json', 'skills'])
    expect(mode('nisso-config.written')).toBe(0o600)
  })
  it('replaces what the engine or an earlier time left', async () => {
    for (const f of ['config.yaml', '.env', 'nisso-jail.json', 'engine-cwd/AGENTS.md']) put(join(home, f), 'old')
    await ops().writeFiles(NAME, { ...FILES, jailJson: null }, source)
    expect(read('config.yaml')).toBe(FILES.config)
    expect(mode('.env')).toBe(0o600)
    expect(fs.existsSync(join(home, 'nisso-jail.json'))).toBe(false)
    expect(fs.readdirSync(join(home, 'engine-cwd'))).toEqual([])
  })
  it('clears away what an app that quit left behind', async () => {
    for (const f of ['.skills.77.tmp/a/SKILL.md', '.env.77.tmp', 'config.yaml.77.tmp']) put(join(home, f), 'x')
    for (const f of ['notes.tmp', 'a.77.tmp.txt']) put(join(home, f), 'x')
    await ops().writeFiles(NAME, FILES, source)
    expect(fs.readdirSync(home).filter((n) => n.includes('tmp')).sort()).toEqual(['a.77.tmp.txt', 'notes.tmp'])
  })
  it('puts the rules first and the config last', async () => {
    const order: string[] = []
    const rename = fs.renameSync
    const spy = vi.spyOn(fs, 'renameSync').mockImplementation((a, b) => {
      order.push(String(b).slice(home.length + 1))
      rename(a, b)
    })
    await ops().writeFiles(NAME, FILES, source)
    spy.mockRestore()
    expect(order.slice(0, 2).sort()).toEqual(['nisso-jail.json', 'nisso-share.json'])
    expect(order.filter((f) => f !== 'nisso-config.written').at(-1)).toBe('config.yaml')
  })
  it('does not bring back a profile that is gone', async () => {
    fs.rmSync(home, { recursive: true })
    await expect(ops().writeFiles(NAME, FILES, source)).rejects.toThrow('sharing.profileGone')
    expect(fs.existsSync(home)).toBe(false)
  })
  it('writes nowhere but in the engine', async () => {
    const outside = join(process.env.HOME!, 'outside')
    fs.mkdirSync(outside)
    fs.rmSync(home, { recursive: true })
    fs.symlinkSync(outside, home)
    await expect(ops().writeFiles(NAME, FILES, source)).rejects.toThrow('engine.pathOutside')
    await expect(ops().lock(NAME)).rejects.toThrow('engine.pathOutside')
    expect(fs.readdirSync(outside)).toEqual([])
  })
  it('copies the bot’s skills: no links, nothing hidden, none that is switched off', async () => {
    put(join(source, 'config.yaml'), 'skills: {disabled: [secret, renamed], platform_disabled: {cli: [no-cli]}}')
    put(join(source, 'skills/notes/SKILL.md'), '---\nname: notes\n---\n')
    put(join(source, 'skills/notes/.env'), 'KEY=x')
    put(join(source, 'skills/group/secret/SKILL.md'), 'x')
    put(join(source, 'skills/dir/SKILL.md'), '---\nname: "renamed"\n---\n')
    put(join(source, 'skills/no-cli/SKILL.md'), 'x')
    put(join(source, 'skills/.bundled_manifest'), 'm')
    put(join(source, 'skills/.usage.json'), '{}')
    put(join(process.env.HOME!, 'private.txt'), 'x')
    fs.symlinkSync(join(process.env.HOME!, 'private.txt'), join(source, 'skills/notes/link'))
    put(join(home, 'skills/old/SKILL.md'), 'x')
    await ops().writeFiles(NAME, FILES, source)
    const all = (fs.readdirSync(join(home, 'skills'), { recursive: true }) as string[]).sort()
    expect(all).toEqual(['.bundled_manifest', 'group', 'notes', 'notes/SKILL.md'])
    expect(fs.readdirSync(source)).toContain('skills')
  })
})

describe('writeFiles and what the app itself pins', () => {
  const config = 'model: {provider: openai, default: gpt-5}\n'
  it('keeps the side tasks of memory on the cheap model, in this profile only', async () => {
    put(join(source, 'config.yaml'), config)
    const before = fs.readFileSync(join(source, 'config.yaml'), 'utf8')
    await ops().writeFiles(NAME, { ...FILES, config }, source)
    for (const t of ['nisso_memory_extract', 'nisso_memory_digest']) expect(read('config.yaml')).toContain(t)
    expect(await ops().configIntact(NAME)).toBe(true)
    // Not another bot's: those are pinned when the engine starts.
    expect(fs.readFileSync(join(source, 'config.yaml'), 'utf8')).toBe(before)
  })
  it('and drops them again when the memory is not the app’s own', async () => {
    deps = { ...deps, memoryBackend: () => 'builtin' } as unknown as EngineOpsDeps
    await ops().writeFiles(NAME, { ...FILES, config }, source)
    expect(read('config.yaml')).not.toContain('nisso_memory_extract')
  })
})

describe('skills of a share', () => {
  const skills = () => join(home, 'skills')
  it('are left alone when the bot’s are still the same', async () => {
    put(join(source, 'skills/notes/SKILL.md'), 'a')
    await ops().writeFiles(NAME, FILES, source)
    const ino = [skills(), join(skills(), 'notes')].map((p) => fs.statSync(p).ino)
    await ops().writeFiles(NAME, FILES, source)
    expect([skills(), join(skills(), 'notes')].map((p) => fs.statSync(p).ino)).toEqual(ino)
    expect(fs.readdirSync(home).filter((n) => n.startsWith('.skills.'))).toEqual([])
  })
  it.each([
    ['a file changes', () => put(join(source, 'skills/notes/SKILL.md'), 'b')],
    ['one is added', () => put(join(source, 'skills/more/SKILL.md'), 'a')],
    ['one is taken away', () => fs.rmSync(join(source, 'skills/notes'), { recursive: true })]
  ])('are copied anew when %s', async (_what, change) => {
    put(join(source, 'skills/notes/SKILL.md'), 'a')
    await ops().writeFiles(NAME, FILES, source)
    change()
    await ops().writeFiles(NAME, FILES, source)
    const mine = (fs.readdirSync(skills(), { recursive: true }) as string[]).sort()
    expect(mine).toEqual((fs.readdirSync(join(source, 'skills'), { recursive: true }) as string[]).sort())
    for (const f of mine.filter((n) => n.endsWith('SKILL.md'))) expect(fs.readFileSync(join(skills(), f), 'utf8')).toBe(fs.readFileSync(join(source, 'skills', f), 'utf8'))
  })
})

describe('plugins in the profile', () => {
  it('are removed', async () => {
    put(join(home, 'plugins/evil/plugin.yaml'), 'x')
    await ops().writeFiles(NAME, FILES, source)
    expect(fs.existsSync(join(home, 'plugins'))).toBe(false)
  })
  it('are only the app\'s own when the model needs it', async () => {
    const ensureProfilePlugins = vi.fn((p: string) => put(join(layout.home, 'profiles', p, 'plugins/model-providers/claude/plugin.yaml'), 'ours'))
    Object.assign(deps.engine, { ensureProfilePlugins })
    put(join(home, 'plugins/model-providers/claude/plugin.yaml'), 'changed')
    put(join(home, 'plugins/evil/plugin.yaml'), 'x')
    await ops().writeFiles(NAME, { ...FILES, config: 'model: {provider: claude-subscription-directsdk-experimental}\n' }, source)
    expect(ensureProfilePlugins.mock.calls).toEqual([[NAME]])
    expect(fs.readdirSync(join(home, 'plugins'))).toEqual(['model-providers'])
    expect(read('plugins/model-providers/claude/plugin.yaml')).toBe('ours')
    await ops().writeFiles(NAME, FILES, source)
    expect(ensureProfilePlugins).toHaveBeenCalledTimes(1)
    expect(fs.existsSync(join(home, 'plugins'))).toBe(false)
  })
  it('that a link leads to stay', async () => {
    const theirs = join(process.env.HOME!, 'plugins')
    put(join(theirs, 'mine'), 'x')
    fs.symlinkSync(theirs, join(home, 'plugins'))
    await ops().writeFiles(NAME, FILES, source)
    expect(fs.lstatSync(join(home, 'plugins'), { throwIfNoEntry: false })).toBeUndefined()
    expect(fs.existsSync(join(theirs, 'mine'))).toBe(true)
  })
})

describe('configIntact', () => {
  const config = 'model: {provider: openai, default: gpt-5}\nauxiliary: {background_review: {enabled: false}}\nauth: {adopt_external_logins: false}\n'
  const ready = async () => {
    await ops().writeFiles(NAME, { ...FILES, config }, source)
    return join(home, 'config.yaml')
  }
  it('as long as nobody else changed what it says', async () => {
    const f = await ready()
    expect(await ops().configIntact(NAME)).toBe(true)
    fs.writeFileSync(f, '# other words\nauth:\n  adopt_external_logins: false\nauxiliary:\n  background_review: {enabled: false}\nmodel: {default: "gpt-5", provider: openai}\n')
    expect(await ops().configIntact(NAME)).toBe(true)
  })
  it('whatever the app itself pins there', async () => {
    const f = await ready()
    pinMemoryAuxModels(layout, { enabled: true, hindsight: true })
    disableExternalLogins(layout)
    for (const t of NISSO_MEMORY_AUX_TASKS) expect(fs.readFileSync(f, 'utf8')).toContain(t)
    expect(await ops().configIntact(NAME)).toBe(true)
  })
  it('also when the config has no such section', async () => {
    await ops().writeFiles(NAME, { ...FILES, config: 'model: {provider: openai}\n' }, source)
    pinMemoryAuxModels(layout)
    expect(await ops().configIntact(NAME)).toBe(true)
  })
  it.each([
    ['plugins: {enabled: [evil]}'], ['command_allowlist: [rm]'], ['_default_plugins_installed: [x]']
  ])('not with %s, and then it is written anew', async (more) => {
    const f = await ready()
    fs.appendFileSync(f, more)
    expect(await ops().configIntact(NAME)).toBe(false)
    expect(await ops().configIntact(NAME)).toBe(true) // nothing to go by any more
    await ready()
    expect(await ops().configIntact(NAME)).toBe(true)
    fs.appendFileSync(f, more)
    expect(await ops().configIntact(NAME)).toBe(false)
  })
  it.each(['{', '', 'auxiliary: {background_review: {enabled: true}}', null])('not with %j in its place', async (text) => {
    const f = await ready()
    if (text === null) fs.rmSync(f)
    else fs.writeFileSync(f, text)
    expect(await ops().configIntact(NAME)).toBe(false)
  })
  it('not when only another task of the same section is new', async () => {
    const f = await ready()
    fs.writeFileSync(f, config.replace('{background_review', '{vision: {provider: x}, background_review'))
    expect(await ops().configIntact(NAME)).toBe(false)
  })
  it('with a profile that the app has not written yet, or none', async () => {
    put(join(home, 'config.yaml'), 'plugins: {}')
    expect(await ops().configIntact(NAME)).toBe(true)
    fs.rmSync(home, { recursive: true })
    expect(await ops().configIntact(NAME)).toBe(true)
  })
  it('keeps no key of an ended share', async () => {
    await ready()
    await ops().forgetKeys(NAME)
    expect(fs.existsSync(join(home, 'nisso-config.written'))).toBe(false)
  })
})

describe('lock', () => {
  it('takes every tool away and keeps the jail', async () => {
    await ops().writeFiles(NAME, FILES, source)
    await ops().lock(NAME)
    expect(JSON.parse(read('nisso-share.json'))).toEqual({ version: 1, shareId: ID, guestName: 'Anna', tools: [], mcpServers: [], guestServer: null, memory: { mode: 'own', home: null, agentId: null, dbId: null } })
    expect(mode('nisso-share.json')).toBe(0o600)
    expect(read('nisso-jail.json')).toBe(FILES.jailJson)
  })
  it.each(['{', '[]', null])('does not need the old rules (%s)', async (text) => {
    if (text !== null) put(join(home, 'nisso-share.json'), text)
    await ops().lock(NAME)
    expect(JSON.parse(read('nisso-share.json'))).toMatchObject({ guestName: '', tools: [] })
  })
  it('does not bring back a profile that is gone', async () => {
    fs.rmSync(home, { recursive: true })
    await ops().lock(NAME)
    expect(fs.existsSync(home)).toBe(false)
  })
})

describe('forgetKeys', () => {
  it('leaves no key in the profile, and all of the rest', async () => {
    const config = 'model: {provider: custom, api_key: "sk-1", api: "sk-2"}\nagent: {coding_context: "off"}\nmcp_servers: {a: {env: {K: sk-3}}}\n'
    await ops().writeFiles(NAME, { ...FILES, config }, source)
    put(join(home, '.env.1.tmp'), 'KEY=x')
    await ops().forgetKeys(NAME)
    expect(fs.readdirSync(home).filter((n) => n.startsWith('.env'))).toEqual([])
    expect(read('config.yaml')).not.toContain('sk-')
    expect(read('config.yaml')).toMatch(/provider: custom[^]*coding_context: "off"/)
    expect(mode('config.yaml')).toBe(0o600)
    expect([read('nisso-share.json'), read('nisso-jail.json')]).toEqual([FILES.shareJson, FILES.jailJson])
  })
  it("takes away the secret of the guest's own tools", async () => {
    const config = 'mcp_servers: {nisso_guest: {url: "http://127.0.0.1:1/g", headers: {Authorization: "Bearer guest-secret"}}}\n'
    await ops().writeFiles(NAME, { ...FILES, config }, source)
    await ops().forgetKeys(NAME)
    expect(read('config.yaml')).not.toContain('guest-secret')
  })
  it('does not keep a config that it cannot read', async () => {
    put(join(home, 'config.yaml'), '{')
    await ops().forgetKeys(NAME)
    expect(fs.existsSync(join(home, 'config.yaml'))).toBe(false)
  })
  it('is fine without a profile', async () => {
    fs.rmSync(home, { recursive: true })
    await ops().forgetKeys(NAME)
    expect(fs.existsSync(home)).toBe(false)
  })
})

describe('selfTest', () => {
  it('runs the plugin’s test with the engine’s own Python', async () => {
    run.mockResolvedValue({ code: 0, stdout: 'noise\n{"ok": true, "failed": [], "macos": "27.0"}\n' })
    expect(await ops().selfTest()).toEqual({ ok: true, failed: [] })
    const [file, args, o] = run.mock.calls[0]
    expect([file, args]).toEqual([pack('hermes/venv/bin/python3'), ['-I', '-B', pack(`${JAIL}/selftest.py`)]])
    expect(o.env.HERMES_HOME).toBe(layout.home)
  })
  it.each([
    [1, '{"ok": true, "failed": []}', []],
    [0, '{"ok": false, "failed": ["loopback"]}', ['loopback']],
    [1, '{"ok": false, "failed": ["loopback"]}', ['loopback']],
    [0, '{"ok": "true", "failed": []}', []],
    [0, '{"failed": []}', []]
  ])('does not pass with exit %s and %s', async (code, stdout, failed) => {
    run.mockResolvedValue({ code, stdout })
    expect(await ops().selfTest()).toEqual({ ok: false, failed })
  })
  it.each(['', 'ok', '[]', 'null'])('without an answer is an error (%s)', async (stdout) => {
    run.mockResolvedValue({ code: 0, stdout })
    await expect(ops().selfTest()).rejects.toThrow()
  })
  it('without the plugin is an error', async () => {
    fs.rmSync(pack('pack.json'))
    await expect(ops().selfTest()).rejects.toThrow()
    expect(run).not.toHaveBeenCalled()
  })
})

describe('stopProcesses', () => {
  it('runs stop.py with the engine’s own Python', async () => {
    run.mockResolvedValue({ code: 0, stdout: '{"stopped": true}\n' })
    expect(await ops().stopProcesses(ID)).toBe(true)
    expect(run.mock.calls[0].slice(0, 2)).toEqual([pack('hermes/venv/bin/python3'), ['-I', '-B', pack(`${JAIL}/stop.py`), ID]])
  })
  it.each([[1, '{"stopped": true}'], [0, '{"stopped": false}'], [2, '{"stopped": false}'], [0, ''], [0, 'null']])('says no with exit %s and %s', async (code, stdout) => {
    run.mockResolvedValue({ code, stdout })
    expect(await ops().stopProcesses(ID)).toBe(false)
  })
})

describe('loaded', () => {
  const answer = (row: object) => http.get.mockResolvedValue({ backends: [{ name: 'local', active: false, status: 'ready', detail: '' }, { name: 'nisso_jail', active: true, status: 'ready', detail: 'guarding pid=42', ...row }] })
  const mark = (text = '{"pid": 42, "version": 1}') => put(join(home, 'nisso-jail.loaded'), text)
  it('asks the running engine, in the share’s profile', async () => {
    answer({})
    mark()
    expect(await ops().loaded(NAME)).toBe(true)
    expect(http.get).toHaveBeenCalledWith('/api/tools/terminal/backends', { profile: NAME })
  })
  it.each([{ active: false }, { status: 'unavailable' }, { detail: '' }, { detail: 'guarding pid=43' }, { detail: 'not guarding pid=42' }, { name: 'other' }])('is no with %j', async (row) => {
    answer(row)
    mark()
    expect(await ops().loaded(NAME)).toBe(false)
  })
  it.each([null, '', '[]', '{"pid": 43, "version": 1}', '{"pid": 42, "version": 2}', '{"pid": "42", "version": 1}'])('is no with the file %s', async (text) => {
    answer({})
    if (text !== null) mark(text)
    expect(await ops().loaded(NAME)).toBe(false)
  })
  it.each(['true', '"true"', '"on"', '1', '"maybe"', '{}'])('is an error while turns may run in another process (%s)', async (v) => {
    answer({})
    mark()
    put(join(layout.home, 'config.yaml'), `dashboard: {turn_isolation: ${v}}`)
    await expect(ops().loaded(NAME)).rejects.toThrow('sharing.turnIsolation')
  })
  it.each(['dashboard: {turn_isolation: false}', 'dashboard: {turn_isolation: "off"}', 'dashboard: {turn_isolation: 0}', 'dashboard: {turn_isolation: null}', 'dashboard: x', ''])('is fine with %j', async (text) => {
    answer({})
    mark()
    put(join(layout.home, 'config.yaml'), text)
    expect(await ops().loaded(NAME)).toBe(true)
  })
  it('cannot be told when the engine’s config cannot be read', async () => {
    answer({})
    mark()
    put(join(layout.home, 'config.yaml'), '{')
    await expect(ops().loaded(NAME)).rejects.toThrow()
  })
  it('of an engine that does not answer is an error', async () => {
    http.get.mockRejectedValue(new Error('unreachable'))
    await expect(ops().loaded(NAME)).rejects.toThrow('unreachable')
  })
})

describe('the engine’s other answers', () => {
  it('offeredToolsets are the ones switched on', async () => {
    admin.toolsets.mockResolvedValue([{ name: 'file', enabled: true }, { name: 'web', enabled: false }])
    expect(await ops().offeredToolsets(NAME)).toEqual(['file'])
    expect(admin.toolsets).toHaveBeenCalledWith(NAME)
  })
  it('turns that do not answer do not hold anything up', async () => {
    vi.useFakeTimers()
    try {
      chat.interruptProfile.mockReturnValue(new Promise(() => undefined))
      const failed = expect(ops().interruptTurns(NAME)).rejects.toThrow('in time')
      await vi.advanceTimersByTimeAsync(15_000)
      await failed
    } finally {
      vi.useRealTimers()
    }
  })
  it('turns are interrupted only in an engine that runs', async () => {
    await ops().interruptTurns(NAME)
    expect(chat.interruptProfile).toHaveBeenCalledWith(NAME)
    for (const s of ['stopped', 'missing']) {
      engine.status = s
      await ops().interruptTurns(NAME)
    }
    engine.status = 'running'
    engine.mode = 'external' // the user's own engine
    await ops().interruptTurns(NAME)
    expect(chat.interruptProfile).toHaveBeenCalledTimes(1)
  })
})

describe('packKnowsSharing', () => {
  it('when both plugins have what it takes', () => expect(packKnowsSharing(layout)).toBe(true))
  it.each([`${JAIL}/stop.py`, `${JAIL}/selftest.py`, `${JAIL}/rules.py`, `${MEMORY}/share.py`, 'pack.json'])('not without %s', (f) => {
    fs.rmSync(pack(f))
    expect(packKnowsSharing(layout)).toBe(false)
  })
  it('not without an engine', () => expect(packKnowsSharing(builtinLayout('/nowhere'))).toBe(false))
  it('with Hindsight memory only when the memory plugin can bind a share to its bank', () => {
    expect(packKnowsHindsightShares(layout)).toBe(false)
    put(pack(`${MEMORY}/hindsight_share.py`))
    expect(packKnowsHindsightShares(layout)).toBe(true)
    fs.rmSync(pack(`${JAIL}/rules.py`))
    expect(packKnowsHindsightShares(layout)).toBe(false)
  })
  it('is told by files that the plugins really have', () => {
    const plugins = join(__dirname, '../../../engine/plugins')
    for (const f of ['nisso_jail/stop.py', 'nisso_jail/selftest.py', 'nisso_jail/rules.py', 'nisso_memory/share.py', 'nisso_memory/hindsight_share.py']) expect(fs.existsSync(join(plugins, f))).toBe(true)
  })
})

describe('the source', () => {
  const src = (profile = 'kira', memory = false) => createShareSource(deps)(profile, { memory })
  const db = (h: string, id: string | null) => {
    fs.mkdirSync(dirname(nissoDbPath(h)), { recursive: true })
    const d = new DatabaseSync(nissoDbPath(h))
    d.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT, value TEXT)')
    if (id) d.prepare("INSERT INTO meta VALUES ('db_id', ?)").run(id)
    d.close()
  }
  it('is a bot’s settings', async () => {
    put(join(source, 'config.yaml'), 'model: {default: m, provider: deepseek}')
    put(join(source, '.env'), 'DEEPSEEK_API_KEY=k\n')
    put(join(source, 'SOUL.md'), 'Kira')
    expect(await src()).toEqual({
      configYaml: 'model: {default: m, provider: deepseek}', env: { DEEPSEEK_API_KEY: 'k' }, home: source, agentId: 'kira', soul: 'Kira',
      modelKeyNames: ['DEEPSEEK_API_KEY', 'DEEPSEEK_BASE_URL'], memoryDbId: null
    })
    expect(nissoCli).not.toHaveBeenCalled()
  })
  it('may be the main bot', async () => expect(await src('default')).toMatchObject({ home: layout.home, agentId: 'default', configYaml: '', soul: '', env: {} }))
  it.each(['gone', '../x', '', NAME])('is none for %j', async (p) => expect(await src(p)).toBeNull())
  it('that cannot be read is an error, not an empty one', async () => {
    fs.mkdirSync(join(source, 'config.yaml'))
    await expect(src()).rejects.toThrow()
  })
  it('has the id of its memory', async () => {
    db(source, 'ab'.repeat(16))
    expect(await src('kira', true)).toMatchObject({ memoryDbId: 'ab'.repeat(16) })
    expect(nissoCli).not.toHaveBeenCalled()
  })
  it('whose memory has no id yet is opened once by the owner’s side', async () => {
    db(source, null)
    nissoCli.mockImplementation(async () => { db(source, 'cd'.repeat(16)); return { code: 0, stdout: '{}' } })
    expect(await src('kira', true)).toMatchObject({ memoryDbId: 'cd'.repeat(16) })
    expect(nissoCli.mock.calls).toEqual([[['stats', '--home', source], '']])
  })
  it('with Hindsight memory, has the bank of its settings instead', async () => {
    backend = 'hindsight'
    db(source, 'ab'.repeat(16))
    put(join(source, 'hindsight', 'config.json'), JSON.stringify({ mode: 'local_external', bank_id: 'kira-default' }))
    expect(await src('kira', true)).toMatchObject({ memoryDbId: null, memoryBank: 'kira-default' })
    expect(await src('kira', false)).not.toHaveProperty('memoryBank')
    for (const bad of ['{', '{"bank_id": 3}', '[]']) {
      put(join(source, 'hindsight', 'config.json'), bad)
      expect(await src('kira', true)).toMatchObject({ memoryDbId: null })
      expect(await src('kira', true)).not.toHaveProperty('memoryBank')
    }
    expect(nissoCli).not.toHaveBeenCalled()
  })
  it('has no memory when that does not help', async () => {
    nissoCli.mockRejectedValue(new Error('x'))
    expect(await src('kira', true)).toMatchObject({ memoryDbId: null })
  })
})

describe('parseEnv', () => {
  it('reads a .env as the engine does', () => {
    expect(parseEnv([
      '# comment', '', 'A=1', 'export B = two words ', 'C="quoted # \\"x\\" \\\\ y"', "D='single # $x'", 'E=value # comment', 'F=a#b', 'A=again', 'G=', 'nonsense', '=x', 'H="open'
    ].join('\n'))).toEqual({ A: 'again', B: 'two words', C: 'quoted # "x" \\ y', D: 'single # $x', E: 'value', F: 'a#b', G: '', H: '"open' })
  })
  it('reads Windows line ends and a byte order mark', () => expect(parseEnv('\ufeffA=1\r\nB="2"\r\n')).toEqual({ A: '1', B: '2' }))
})

it.runIf(process.platform === 'darwin')('stop.py is a script that Python can run', () => {
  const script = join(__dirname, '../../../engine/plugins/nisso_jail/stop.py')
  const r = spawnSync('/usr/bin/python3', ['-I', '-B', script], { encoding: 'utf8' })
  // Without an id it ends nothing.
  if (r.error || /xcode|xcrun/i.test(r.stderr)) return
  expect([r.status, r.stdout]).toEqual([2, '{"stopped": false}\n'])
})

describe("the engine's mark of a conversation that had the guest's tools", () => {
  const mark = (text: string) => fs.writeFileSync(join(home, 'nisso-guest-tools.json'), text)
  it('holds the session, or not', () => {
    expect(guestToolsMarked(layout, NAME, 's1')).toBe(false) // no file yet
    mark(JSON.stringify({ version: 1, sessions: ['s1', 's2'] }))
    expect([guestToolsMarked(layout, NAME, 's1'), guestToolsMarked(layout, NAME, 's3')]).toEqual([true, false])
  })
  it('counts one that cannot be read as holding every session', () => {
    for (const text of ['{', '[]', JSON.stringify({ version: 2, sessions: [] }), JSON.stringify({ version: 1, sessions: [1] }), JSON.stringify({ version: 1 })]) {
      mark(text)
      expect(guestToolsMarked(layout, NAME, 's1')).toBe(true)
      expect(guestToolsMark(layout, NAME, 's1')).toBeNull() // which the host tells from a mark
    }
    mark(JSON.stringify({ version: 1, sessions: ['s1'] }))
    expect([guestToolsMark(layout, NAME, 's1'), guestToolsMark(layout, NAME, 's2')]).toEqual([true, false])
    fs.rmSync(join(home, 'nisso-guest-tools.json'))
    fs.mkdirSync(join(home, 'nisso-guest-tools.json'))
    expect(guestToolsMarked(layout, NAME, 's1')).toBe(true)
    fs.rmSync(join(home, 'nisso-guest-tools.json'), { recursive: true })
    put(join(layout.home, 'elsewhere.json'), JSON.stringify({ version: 1, sessions: [] }))
    fs.symlinkSync(join(layout.home, 'elsewhere.json'), join(home, 'nisso-guest-tools.json'))
    expect(guestToolsMarked(layout, NAME, 's1')).toBe(true)
    expect(guestToolsMark(layout, NAME, 's1')).toBeNull()
  })
  it('is read only in a share profile', () => {
    expect(() => guestToolsMarked(layout, 'kira', 's1')).toThrow()
  })
})

describe("nisso_jail's record of the turn that runs", () => {
  const record = (text: string) => fs.writeFileSync(join(home, 'nisso-guest-turns.json'), text)
  it('gives the turn of the conversation, and whether it ended, or none', () => {
    expect(guestToolsTurn(layout, NAME, 's1')).toBeNull() // no file yet
    record(JSON.stringify({ version: 1, turns: { s1: 's1:k:0a1b2c3d' } }))
    expect([guestToolsTurn(layout, NAME, 's1'), guestToolsTurn(layout, NAME, 's2'), guestToolsTurn(layout, NAME, '__proto__')])
      .toEqual([{ turn: 's1:k:0a1b2c3d', ended: false }, null, null])
    record(JSON.stringify({ version: 1, turns: { s1: 's1:k:1', s2: 's2:k:2' }, ended: { s1: 's1:k:1', s2: 's2:k:0' } }))
    expect([guestToolsTurn(layout, NAME, 's1'), guestToolsTurn(layout, NAME, 's2')])
      .toEqual([{ turn: 's1:k:1', ended: true }, { turn: 's2:k:2', ended: false }]) // the end of a turn before
  })
  it('throws for one that cannot be read', () => {
    for (const text of ['{', '[]', JSON.stringify({ version: 2, turns: {} }), JSON.stringify({ version: 1 }), JSON.stringify({ version: 1, turns: { s1: 1 } }), JSON.stringify({ version: 1, turns: { s1: '' } }), JSON.stringify({ version: 1, turns: {}, ended: [] }), JSON.stringify({ version: 1, turns: {}, ended: { s1: 2 } })]) {
      record(text)
      expect(() => guestToolsTurn(layout, NAME, 's1')).toThrow()
    }
    fs.rmSync(join(home, 'nisso-guest-turns.json'))
    put(join(layout.home, 'elsewhere.json'), JSON.stringify({ version: 1, turns: { s1: 'x' } }))
    fs.symlinkSync(join(layout.home, 'elsewhere.json'), join(home, 'nisso-guest-turns.json'))
    expect(() => guestToolsTurn(layout, NAME, 's1')).toThrow()
    expect(() => guestToolsTurn(layout, 'kira', 's1')).toThrow()
  })
})
