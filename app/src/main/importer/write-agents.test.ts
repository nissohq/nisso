// @vitest-environment node
import fs from 'node:fs'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { parse } from 'yaml'
import { checkProfileName, type CreateBotInput } from '../../shared/bots'
import { decodeError } from '../../shared/i18n/errors'
import type { AgentChoice, ImportAgent, ImportSource } from '../../shared/importer'
import { isolateHome, tempUserData } from '../engine/fixtures'
import { builtinLayout, type BuiltinLayout } from '../engine/paths'
import { StateFile } from '../state-file'
import { createBotMap, type BotMap } from './bot-map'
import { importedProfileId, writeAgent, type AgentDeps } from './write-agents'

describe('importedProfileId', () => {
  it('gives an id no source agent uses', () => expect(importedProfileId('Dev', ['default'], ['default', 'dev'])).toBe('dev-nisso'))
  it('numbers a taken id', () => expect(importedProfileId('Dev', ['dev-nisso'], ['dev'])).toBe('dev-nisso-2'))
  it('avoids an id that a source agent has', () => expect(importedProfileId('Dev', [], ['dev', 'dev-nisso', 'dev-nisso-2'])).toBe('dev-nisso-3'))
  it('always gives a valid id', () => {
    // "share-…" gets a word in front, so its cut falls elsewhere.
    for (const name of ['日本', '', '__x', '../../etc', 'share-anna', 'root', 'x'.repeat(200), `${'x'.repeat(49)}-y`, `share-${'x'.repeat(37)}-y`, `share-${'x'.repeat(37)}_-y`]) {
      const id = importedProfileId(name, [], [])
      expect(checkProfileName(id, [])).toEqual({ ok: true, id })
    }
  })
})

const S: ImportSource = { kind: 'hermes', path: '/old' }
let layout: BuiltinLayout
let stage: string
let map: BotMap
let profiles: { name: string; displayName: string }[]
let created: CreateBotInput[]
let admin: Record<'profiles' | 'saveSoul' | 'saveDescription' | 'toolsets' | 'setToolset' | 'modelInfo' | 'setModel', ReturnType<typeof vi.fn>>
let createBot: ReturnType<typeof vi.fn<AgentDeps['createBot']>>
let appMcp: { gate: boolean; urlFor: ReturnType<typeof vi.fn>; register: ReturnType<typeof vi.fn> }
const deps = () => ({ layout, map, sourceIds: ['default', 'dev'], createBot, admin, appMcp }) as unknown as AgentDeps
const dirOf = (bot: string) => (bot === 'default' ? layout.home : join(layout.home, 'profiles', bot))
const soulOf = (bot: string) => fs.readFileSync(join(dirOf(bot), 'SOUL.md'), 'utf8')

const agent = (over: Partial<ImportAgent> = {}) => ({ id: 'dev', main: false, name: 'Dev', description: '', hasSoul: true, ...over }) as ImportAgent
const choice = (over: Partial<AgentChoice> = {}) => ({ id: 'dev', persona: false, ...over }) as AgentChoice
const write = (a = agent(), c = choice()) => writeAgent(deps(), S, a, c, stage)
const config = (over: object = {}) =>
  fs.writeFileSync(join(stage, 'config.json'), JSON.stringify({ name: 'Dev', description: '', toolsets: null, mcp_servers: {}, missing_keys: {}, ...over }))
function make(id: string, soul: string | null): void {
  profiles.push({ name: id, displayName: id })
  fs.mkdirSync(dirOf(id), { recursive: true })
  if (soul !== null) fs.writeFileSync(join(dirOf(id), 'SOUL.md'), soul)
}

beforeEach(() => {
  isolateHome()
  const userData = tempUserData()
  layout = builtinLayout(userData)
  stage = join(layout.importDir, 'run', 'dev')
  fs.mkdirSync(stage, { recursive: true })
  fs.mkdirSync(layout.home, { recursive: true })
  config()
  fs.writeFileSync(join(stage, 'SOUL.md'), '# Dev\n')
  map = createBotMap(new StateFile(join(userData, 'import-bots.json')))
  profiles = [{ name: 'default', displayName: 'Nisso' }]
  created = []
  createBot = vi.fn<AgentDeps['createBot']>(async (i) => {
    created.push(i)
    make(i.id, i.soul)
    return { id: i.id, created: true, steps: [], warnings: [] }
  })
  appMcp = { gate: true, urlFor: vi.fn(() => (p: string) => `http://x/${p}`), register: vi.fn(async (_url: unknown, bots: string[]) => ({ changed: bots, failed: [] as string[] })) }
  admin = {
    profiles: vi.fn(async () => profiles),
    saveSoul: vi.fn(async (bot: string, text: string) => fs.writeFileSync(join(dirOf(bot), 'SOUL.md'), text)),
    saveDescription: vi.fn(async () => {}),
    toolsets: vi.fn(async () => [{ name: 'web', enabled: true }, { name: 'terminal', enabled: true }, { name: 'browser', enabled: false }, { name: 'stt', enabled: true }]),
    setToolset: vi.fn(async () => {}),
    modelInfo: vi.fn(async (bot?: string) => ({ provider: 'p', model: bot === 'default' ? 'm' : '' })),
    setModel: vi.fn(async () => ({ ok: true }))
  }
})

describe('the main agent', () => {
  const main = agent({ id: 'default', main: true })

  it('the main agent maps to the main bot and creates nothing', async () => {
    fs.writeFileSync(join(layout.home, 'SOUL.md'), 'mine')
    expect(await write(main)).toEqual({ bot: 'default', created: false, warnings: [] })
    expect(map.get(S, 'default')).toBe('default')
    expect(createBot).not.toHaveBeenCalled()
    expect(admin.setToolset).not.toHaveBeenCalled()
    expect(soulOf('default')).toBe('mine')
  })

  it('the main persona is written only when ticked, after a backup of SOUL.md', async () => {
    const backup = (n: string) => fs.readFileSync(join(layout.home, `SOUL.md.before-import${n}`), 'utf8')
    fs.writeFileSync(join(layout.home, 'SOUL.md'), 'mine')
    admin.saveSoul.mockImplementationOnce(async (bot: string, text: string) => {
      expect(backup('')).toBe('mine')
      fs.writeFileSync(join(dirOf(bot), 'SOUL.md'), text)
    })
    await write(main, choice({ persona: true }))
    expect(soulOf('default')).toBe('# Dev\n')
    // Repeated: nothing to do, and the backup stays what it was.
    await write(main, choice({ persona: true }))
    expect(admin.saveSoul).toHaveBeenCalledTimes(1)
    // A later one never overwrites the first backup.
    fs.writeFileSync(join(layout.home, 'SOUL.md'), 'edited')
    await write(main, choice({ persona: true }))
    expect([backup(''), backup('-2')]).toEqual(['mine', 'edited'])
  })

  it('without a backup the persona is not replaced', async () => {
    fs.mkdirSync(join(layout.home, 'SOUL.md')) // cannot be read as a file
    expect((await write(main, choice({ persona: true }))).warnings).toEqual(['soul'])
    expect(admin.saveSoul).not.toHaveBeenCalled()
  })

  it('keeps its own tools, and says so when the old list differs', async () => {
    for (const [toolsets, warnings] of [
      [['web', 'terminal'], []], [['hermes-cli'], []], [['web'], ['mainToolsKept']], [['hermes-cli', 'browser'], ['mainToolsKept']],
      [['web', 'terminal', 'gone'], ['mainToolsKept']], [['web', 'terminal', 'files'], ['mainToolsKept']]
    ]) {
      config({ toolsets, mcp_servers: { files: {} } })
      expect([toolsets, (await write(main)).warnings]).toEqual([toolsets, warnings])
    }
    expect(admin.setToolset).not.toHaveBeenCalled()
  })

  it('an empty or damaged persona replaces nothing', async () => {
    fs.writeFileSync(join(layout.home, 'SOUL.md'), 'mine')
    fs.writeFileSync(join(stage, 'SOUL.md'), ' \n')
    expect((await write(main, choice({ persona: true }))).warnings).toEqual([])
    fs.writeFileSync(join(stage, 'SOUL.md'), Buffer.from([0x61, 0xff, 0xfe]))
    expect((await write(main, choice({ persona: true }))).warnings).toEqual(['soul'])
    expect(soulOf('default')).toBe('mine')
  })
})

describe('another agent', () => {
  it('becomes a bot of its own, with its name and description as they were', async () => {
    const r = await write(agent({ name: 'Dev Ò', description: 'Writes code; no full stop' }))
    expect(r).toEqual({ bot: 'dev-o-nisso', created: true, warnings: [] })
    expect(created[0]).toMatchObject({
      id: 'dev-o-nisso', profileId: 'dev-o-nisso', displayName: 'Dev Ò', source: { kind: 'empty' }, model: null, shareKeys: true, appMcp: true, telegram: null, routine: null
    })
    expect(admin.saveDescription).toHaveBeenCalledWith('dev-o-nisso', 'Writes code; no full stop')
    expect(parse(fs.readFileSync(join(dirOf('dev-o-nisso'), 'profile.yaml'), 'utf8'))).toEqual({ display_name: 'Dev Ò' })
  })

  it('persona text is passed byte for byte, also with {owner} placeholders in it', async () => {
    const soul = '﻿# Dev {owner} {{OWNER}}\r\n\r\n  Hermes Agent $& \n\n'
    fs.writeFileSync(join(stage, 'SOUL.md'), soul)
    await write()
    expect(created[0].soul).toBe(soul)
  })

  it('a second run returns the same bot and does not write its persona', async () => {
    await write()
    fs.writeFileSync(join(dirOf('dev-nisso'), 'SOUL.md'), 'edited in Nisso')
    expect(await write(agent(), choice({ persona: true }))).toEqual({ bot: 'dev-nisso', created: false, warnings: [] })
    expect(soulOf('dev-nisso')).toBe('edited in Nisso')
    expect(createBot).toHaveBeenCalledTimes(1)
  })

  it('a mapped bot deleted in Nisso is created again', async () => {
    await write()
    profiles.pop()
    fs.rmSync(dirOf('dev-nisso'), { recursive: true })
    expect(await write()).toMatchObject({ bot: 'dev-nisso', created: true })
    expect(created).toHaveLength(2)
  })

  it('a taken display name becomes "Dev 2"', async () => {
    profiles.push({ name: 'coder', displayName: 'dev' })
    await write()
    expect(created[0]).toMatchObject({ id: 'dev-nisso', displayName: 'Dev 2' })
  })

  it('a name that another bot has as its id is taken too', async () => {
    profiles.push({ name: 'dev', displayName: 'Something' })
    await write()
    expect(created[0]).toMatchObject({ id: 'dev-nisso', displayName: 'Dev 2' })
  })

  it('a run cut off after the bot was made finishes that bot', async () => {
    createBot.mockImplementation(async (i) => {
      make(i.id, 'the default one')
      throw new Error('quit')
    })
    await expect(write(agent({ description: 'x' }))).rejects.toThrow()
    expect(map.get(S, 'dev')).toBeNull()
    expect(await write(agent({ description: 'x' }))).toEqual({ bot: 'dev-nisso', created: true, warnings: [] })
    expect(createBot).toHaveBeenCalledTimes(1)
    expect(soulOf('dev-nisso')).toBe('# Dev\n')
    expect(admin.setModel).toHaveBeenCalledWith('p', 'm', true, 'dev-nisso')
    expect(admin.saveDescription).toHaveBeenCalledWith('dev-nisso', 'x')
    expect(map.get(S, 'dev')).toBe('dev-nisso')
  })

  it('a bot that was made although its creation failed is finished at once', async () => {
    createBot.mockImplementation(async (i) => {
      make(i.id, null)
      return { id: i.id, created: false, steps: [{ id: i.id, step: 'profile', status: 'failed' }], warnings: ['x'] }
    })
    expect(await write()).toEqual({ bot: 'dev-nisso', created: true, warnings: [] })
    expect(soulOf('dev-nisso')).toBe('# Dev\n')
    expect(appMcp.register).toHaveBeenCalledWith(expect.any(Function), ['dev-nisso'])
  })

  it.each([
    ['fails', () => appMcp.register.mockResolvedValue({ changed: [], failed: ['dev-nisso'] }), ['appMcp']],
    ['has no server yet', () => appMcp.urlFor.mockReturnValue(null), ['appMcp']],
    ['is not for this build', () => (appMcp.gate = false), []]
  ])('such a bot is named when adding the app’s own tools %s', async (_, change, warnings) => {
    change()
    createBot.mockImplementation(async (i) => {
      make(i.id, null)
      return { id: i.id, created: false, steps: [], warnings: [] }
    })
    expect((await write()).warnings).toEqual(warnings)
  })

  it('says which step failed in codes, never in the raw text', async () => {
    createBot.mockImplementation(async (i) => {
      make(i.id, i.soul)
      return { id: i.id, created: true, steps: [{ id: i.id, step: 'model', status: 'failed', detail: 'engine: sk-1' }], warnings: ['Model: engine: sk-1'] }
    })
    expect((await write()).warnings).toEqual(['model'])
  })

  it('a bot that could not be made is an error of ours, and can be tried again', async () => {
    createBot.mockResolvedValue({ id: 'dev-nisso', created: false, steps: [], warnings: ['engine said no'] })
    const e = await write().catch((x: unknown) => x)
    expect(decodeError(e)).toMatchObject({ code: 'importer.agentFailed', params: { name: 'Dev' } })
    expect(map.get(S, 'dev')).toBeNull()
  })

  it('sets the tools the agent had, and names those that are not here', async () => {
    config({ toolsets: ['browser', 'web', 'gone', 'files-server'], mcp_servers: { 'files-server': {} } })
    expect((await write()).warnings).toEqual(['toolset:gone', 'mcpLimit:files-server'])
    expect(admin.setToolset.mock.calls).toEqual([['terminal', false, 'dev-nisso'], ['browser', true, 'dev-nisso']])
  })

  it('names the only MCP servers the agent could use, in either spelling', async () => {
    config({ toolsets: ['hermes-cli', 'mcp-a', 'mcp-b', 'c'], mcp_servers: { a: {}, 'mcp-b': {}, b: {}, c: {}, other: {} } })
    expect((await write()).warnings).toEqual(['mcpLimit:a', 'mcpLimit:mcp-b', 'mcpLimit:c'])
  })

  it('a list with the engine’s default set only adds to it', async () => {
    config({ toolsets: ['hermes-cli', 'browser'] })
    expect((await write()).warnings).toEqual([])
    expect(admin.setToolset.mock.calls).toEqual([['browser', true, 'dev-nisso']])
  })
})

it('a bot that this run made is finished when asked to, and nothing is made twice', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  config({ toolsets: ['web', 'terminal'] })
  admin.saveDescription.mockRejectedValueOnce(new Error('away'))
  admin.toolsets.mockRejectedValueOnce(new Error('away'))
  const about = agent({ description: 'Writes code' })
  expect((await write(about)).warnings).toEqual(['description', 'access'])
  fs.writeFileSync(join(dirOf('dev-nisso'), 'SOUL.md'), '')
  // Not asked to: it is left alone.
  expect(await write(about)).toEqual({ bot: 'dev-nisso', created: false, warnings: [] })
  expect(soulOf('dev-nisso')).toBe('')
  expect(await writeAgent({ ...deps(), finishes: true }, S, about, choice(), stage)).toEqual({ bot: 'dev-nisso', created: true, warnings: [] })
  expect(soulOf('dev-nisso')).toBe('# Dev\n')
  expect(admin.saveDescription).toHaveBeenCalledTimes(2)
  expect(created).toHaveLength(1)
  log.mockRestore()
})
