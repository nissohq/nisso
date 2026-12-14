// @vitest-environment node
import { describe, it, expect, vi, afterEach } from 'vitest'
import fs from 'node:fs'
import { join } from 'node:path'
import type { AdminProfile } from '../../shared/admin'
import type { EngineMode } from '../../shared/engine'
import { decodeError } from '../../shared/i18n/errors'
import type { CreateBotInput } from '../../shared/bots'
import { EventEmitter } from 'node:events'
import type { Engine } from '../engine/types'
import { isolateHome } from '../engine/fixtures'
import { Prefs } from '../prefs'
import { StateFile } from '../state-file'
import { markImportedPersona, OnboardingService, settleAbandonedRerun, type OnboardingDeps } from './service'
import { OnboardingStore } from './store'

afterEach(() => vi.restoreAllMocks())

function fakeChat(reply: 'now' | 'never' = 'now') {
  const chat = new EventEmitter() as EventEmitter & { create: ReturnType<typeof vi.fn>; submit: ReturnType<typeof vi.fn> }
  let n = 0
  chat.create = vi.fn(async () => ({ storedId: `s${++n}`, profile: 'default', title: null, rows: [], hasOlder: false, running: false }))
  chat.submit = vi.fn(async (storedId: string) => {
    if (reply === 'now') setTimeout(() => chat.emit('event', { storedId, type: 'message.complete', payload: {} }), 0)
    return { status: 'ok' }
  })
  return chat
}

function setup(o: { runtime?: EngineMode; prefsRaw?: unknown; installed?: { core: boolean; memory: boolean; memoryLocal?: boolean }; install?: () => Promise<void>; reply?: 'now' | 'never'; board?: string | null; cardFails?: boolean } = {}) {
  const home = isolateHome()
  const userData = join(home, 'Library', 'Application Support', 'Nisso')
  fs.mkdirSync(userData, { recursive: true })
  const prefsFile = join(userData, 'prefs.json')
  const storeFile = join(userData, 'onboarding.json')
  if (o.prefsRaw !== undefined) fs.writeFileSync(prefsFile, JSON.stringify(o.prefsRaw))
  const prefs = new Prefs(new StateFile(prefsFile), { home, osLocale: () => 'hu-HU', fullName: () => 'Kovács Anna' })
  const store = new OnboardingStore(new StateFile(storeFile))
  const engine = { mode: o.runtime ?? 'builtin', owned: (o.runtime ?? 'builtin') === 'builtin' } as unknown as Engine
  const admin = {
    saveSoul: vi.fn(async (_p: string, _c: string) => undefined),
    modelInfo: vi.fn(async () => ({ model: '', provider: '', effectiveContextLength: 0, capabilities: {}, effort: '' })),
    profiles: vi.fn(async (): Promise<AdminProfile[]> => [{ name: 'default', displayName: '', isDefault: true } as AdminProfile]),
    renameProfile: vi.fn(async (_p: string, name: string) => ({ name })),
    soul: vi.fn(async (_p: string) => ({ content: '', exists: false }))
  }
  const relaunch = vi.fn()
  const installEngine = vi.fn(async (_kinds: string[]) => (o.install ?? (async () => undefined))())
  const saveKeyAndModel = vi.fn(async (provider: string, _key: string) => ({ provider, model: 'claude-sonnet-5-5' }))
  const deps: OnboardingDeps = {
    prefs,
    store,
    engine: () => engine,
    admin,
    saveKeyAndModel,
    installEngine,
    engineInstalled: () => o.installed ?? { core: false, memory: false },
    relaunch,
    soulHash: new StateFile(join(userData, 'onboarding-soul.json')),
    mkdir: async (p) => {
      await fs.promises.mkdir(p, { recursive: true })
    },
    team: {
      existing: vi.fn(async () => ['default']),
      createBot: vi.fn(async (input: CreateBotInput) => ({ id: input.id, created: true, steps: [], warnings: [] }))
    },
    firstTask: {
      chat: fakeChat(o.reply ?? 'now') as never,
      createTask: vi.fn(async () => {
        if (o.cardFails) throw new Error('board down')
        return { id: 't_1' }
      }),
      firstBoard: vi.fn(async () => (o.board === undefined ? 'product' : o.board))
    }
  }
  const svc = new OnboardingService(deps)
  return { home, userData, prefsFile, storeFile, prefs, store, admin, relaunch, installEngine, saveKeyAndModel, svc, deps }
}

const codeOf = async (p: Promise<unknown>): Promise<string | null> => {
  try {
    await p
  } catch (e) {
    return decodeError(e)?.code ?? null
  }
  return null
}

describe('OnboardingService', () => {
  it('walks owner → mode → model → folders → assistant in builtin and persists each choice', async () => {
    const s = setup({ runtime: 'builtin' })
    expect((await s.svc.state()).status).toBe('pending')
    expect((await s.svc.state()).step).toBe('owner')

    expect(s.prefs.get().language).toBe('en')

    let r = await s.svc.advance({ step: 'owner', ownerName: '  Penny ' })
    expect(s.prefs.get().onboarding.status).toBe('in-progress')
    expect(s.prefs.get().ownerName).toBe('Penny')

    r = await s.svc.advance({ step: 'mode', memory: 'none' })
    expect(r).toMatchObject({ ok: true, state: { step: 'model' } })
    expect(s.prefs.get().engine).toEqual({ mode: 'builtin', memory: 'none' })
    expect(s.relaunch).not.toHaveBeenCalled()

    expect(await codeOf(s.svc.advance({ step: 'model' }))).toBe('onboarding.modelMissing')
    expect(await s.svc.saveKey('anthropic', 'sk-ant-x')).toEqual({ provider: 'anthropic', model: 'claude-sonnet-5-5' })
    r = await s.svc.advance({ step: 'model', provider: 'anthropic', model: 'claude-sonnet-5-5' })
    expect(r).toMatchObject({ ok: true, state: { step: 'folders' } })

    const docs = join(s.home, 'Work', 'Nisso docs')
    r = await s.svc.advance({ step: 'folders', documentRoot: docs })
    expect(fs.statSync(docs).isDirectory()).toBe(true)
    expect(s.prefs.get().documentRoots[0]).toEqual({ label: 'Nisso docs', path: docs })

    r = await s.svc.advance({ step: 'assistant', assistantName: 'Ada', tone: 'friendly', business: 'bakery' })
    expect(r).toMatchObject({ ok: true, state: { step: 'team', draft: { assistantName: 'Ada', tone: 'friendly', business: 'bakery', memory: 'none' } } })
    expect(s.admin.saveSoul).toHaveBeenCalledTimes(1)
    expect(s.admin.saveSoul.mock.calls[0][0]).toBe('default')
    expect(s.admin.saveSoul.mock.calls[0][1]).toContain('Respond to Penny in the language Penny writes in.')

    // A fresh service on the same files resumes where the walk stopped.
    const again = new OnboardingService(s.deps)
    expect(await again.state()).toMatchObject({ step: 'team', status: 'in-progress', draft: { assistantName: 'Ada' } })
  })

  it('other document roots stay after the new one', async () => {
    const s = setup({ runtime: 'builtin' })
    const old = s.prefs.get().documentRoots
    await s.svc.advance({ step: 'owner', ownerName: 'G' })
    await s.svc.advance({ step: 'mode', memory: 'hindsight' })
    await s.svc.saveKey('openai', 'k')
    await s.svc.advance({ step: 'model' })
    const docs = join(s.home, 'Docs')
    await s.svc.advance({ step: 'folders', documentRoot: docs })
    expect(s.prefs.get().documentRoots).toEqual([{ label: 'Docs', path: docs }, ...old.filter((r) => r.path !== docs)])
  })

  it('a document root inside the engine home or relative is refused before any mkdir', async () => {
    const s = setup({ runtime: 'builtin' })
    s.store.write({ step: 'folders', draft: (await s.svc.state()).draft, chosenMode: 'builtin' })
    const inside = join(s.home, '.hermes', 'docs')
    expect(await codeOf(s.svc.advance({ step: 'folders', documentRoot: inside }))).toBe('onboarding.folderInvalid')
    expect(fs.existsSync(inside)).toBe(false)
    expect(await codeOf(s.svc.advance({ step: 'folders', documentRoot: 'docs' }))).toBe('onboarding.folderInvalid')
  })

  it('the engine step on a dev run against another engine sets the built-in one and relaunches into the model step', async () => {
    const s = setup({ runtime: 'external' })
    await s.svc.advance({ step: 'owner', ownerName: 'Anna' })
    expect(await s.svc.advance({ step: 'mode', memory: 'nisso' })).toEqual({ ok: false, relaunching: true })
    expect(s.relaunch).toHaveBeenCalledTimes(1)
    expect(s.prefs.get().engine.mode).toBe('builtin')
    expect(s.store.read()).toMatchObject({ step: 'model', chosenMode: 'builtin' })
  })

  it('a run an older version left past the engine step with another engine goes back to that step', async () => {
    const s = setup({ runtime: 'builtin', prefsRaw: { prefsVersion: 2, engine: { mode: 'external' }, onboarding: { status: 'in-progress' } } })
    s.store.write({ step: 'assistant', draft: (await s.svc.state()).draft, chosenMode: 'external' })
    expect((await s.svc.state()).step).toBe('mode')
  })

  it('a name given in the wizard becomes the display name of the main assistant; the default needs no rename', async () => {
    const s = setup({ runtime: 'builtin' })
    await toTeam(s)
    expect(s.admin.renameProfile).not.toHaveBeenCalled()
    await s.svc.back()
    await s.svc.advance({ step: 'assistant', assistantName: 'Ada', tone: 'concise', business: '', confirm: true })
    expect(s.admin.renameProfile).toHaveBeenCalledWith('default', 'Ada')
  })

  it('builtin mode starts the engine install without awaiting it', async () => {
    let finish: () => void = () => {}
    const pending = new Promise<void>((r) => (finish = r))
    const s = setup({ runtime: 'builtin', install: () => pending })
    await s.svc.advance({ step: 'owner', ownerName: 'G' })
    const r = await s.svc.advance({ step: 'mode', memory: 'hindsight' })
    expect(r.ok).toBe(true)
    expect(s.installEngine).toHaveBeenCalledWith(['core', 'memory'])
    finish()

    const off = setup({ runtime: 'builtin' })
    await off.svc.advance({ step: 'owner', ownerName: 'G' })
    await off.svc.advance({ step: 'mode', memory: 'none' })
    expect(off.installEngine).toHaveBeenCalledWith(['core'])

    const failing = setup({ runtime: 'builtin', install: async () => { throw new Error('net down') } })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await failing.svc.advance({ step: 'owner', ownerName: 'G' })
    expect((await failing.svc.advance({ step: 'mode', memory: 'none' })).ok).toBe(true)
    await new Promise((r) => setTimeout(r, 0))
    expect(warn).toHaveBeenCalled()

    const installed = setup({ runtime: 'builtin', installed: { core: true, memory: true } })
    await installed.svc.advance({ step: 'owner', ownerName: 'G' })
    await installed.svc.advance({ step: 'mode', memory: 'hindsight' })
    expect(installed.installEngine).not.toHaveBeenCalled()
  })

  it('resume restarts an interrupted built-in install once', async () => {
    const s = setup({ runtime: 'builtin' })
    await s.svc.advance({ step: 'owner', ownerName: 'G' })
    await s.svc.advance({ step: 'mode', memory: 'hindsight' })
    // After a relaunch: a new service, the install is not running.
    const again = new OnboardingService(s.deps)
    await again.resume()
    await again.resume()
    expect(s.installEngine).toHaveBeenCalledTimes(2)
    const done = setup({ runtime: 'builtin', prefsRaw: { prefsVersion: 2, engine: { mode: 'external' } } })
    await done.svc.resume()
    expect(done.installEngine).not.toHaveBeenCalled()
  })

  it('wrong step is refused', async () => {
    const s = setup()
    expect(await codeOf(s.svc.advance({ step: 'language', language: 'hu' } as never))).toBe('onboarding.wrongStep')
    expect(await codeOf(s.svc.advance({ step: 'assistant', assistantName: 'x', tone: 'concise', business: '' }))).toBe('onboarding.wrongStep')
    expect(await codeOf(s.svc.advance({ step: 'nope' } as never))).toBe('onboarding.wrongStep')
    expect(await codeOf(s.svc.advance(null as never))).toBe('onboarding.wrongStep')
    expect(s.prefs.get().onboarding.status).toBe('pending')
    // An earlier step can be submitted again.
    await s.svc.advance({ step: 'owner', ownerName: 'G' })
    expect((await s.svc.advance({ step: 'owner', ownerName: 'H' })).ok).toBe(true)
  })

  it('a finished wizard refuses every advance (an existing install never re-enters it by accident)', async () => {
    const s = setup({ prefsRaw: { prefsVersion: 2, engine: { mode: 'builtin' }, onboarding: { status: 'done' } } })
    expect(s.prefs.get().onboarding.status).toBe('done')
    expect(await codeOf(s.svc.advance({ step: 'owner', ownerName: 'Penny' }))).toBe('onboarding.wrongStep')
    expect(s.prefs.get().ownerName).toBe('Anna')
    expect(fs.existsSync(s.storeFile)).toBe(false)
  })

  it('owner name is validated', async () => {
    const s = setup()
    expect(await codeOf(s.svc.advance({ step: 'owner', ownerName: '   ' }))).toBe('onboarding.ownerInvalid')
    expect(await codeOf(s.svc.advance({ step: 'owner', ownerName: 'x'.repeat(61) }))).toBe('onboarding.ownerInvalid')
    expect((await s.svc.state()).step).toBe('owner')
  })

  it('key never persisted or logged', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}))
    const s = setup({ runtime: 'builtin' })
    await s.svc.advance({ step: 'owner', ownerName: 'G' })
    await s.svc.advance({ step: 'mode', memory: 'hindsight' })
    await s.svc.saveKey('anthropic', 'sk-ant-SECRET')
    await s.svc.advance({ step: 'model', provider: 'anthropic' })
    await s.svc.advance({ step: 'folders', documentRoot: join(s.home, 'Docs') })
    await s.svc.advance({ step: 'assistant', assistantName: 'H', tone: 'concise', business: '' })
    // A failing save must not echo the key either.
    s.saveKeyAndModel.mockRejectedValueOnce(new Error('upstream said: sk-ant-SECRET2 is bad'))
    await s.svc.back()
    await s.svc.back()
    await s.svc.back()
    const code = await codeOf(s.svc.saveKey('anthropic', 'sk-ant-SECRET2'))
    expect(code).toBe('onboarding.keySaveFailed')
    expect(fs.readFileSync(s.prefsFile, 'utf8')).not.toContain('SECRET')
    expect(fs.readFileSync(s.storeFile, 'utf8')).not.toContain('SECRET')
    for (const spy of spies) for (const call of spy.mock.calls) expect(JSON.stringify(call.map(String))).not.toContain('SECRET')
  })

  it('saveKey is refused in external mode', async () => {
    const s = setup({ runtime: 'external' })
    s.store.write({ step: 'model', draft: (await s.svc.state()).draft, chosenMode: 'builtin' })
    expect(await codeOf(s.svc.saveKey('anthropic', 'sk-x'))).toBe('onboarding.wrongStep')
    expect(s.saveKeyAndModel).not.toHaveBeenCalled()
  })

  it('emits state on every change', async () => {
    const s = setup()
    const seen: string[] = []
    s.svc.on('state', (st) => seen.push(st.step))
    await s.svc.advance({ step: 'owner', ownerName: 'G' })
    await s.svc.back()
    expect(seen).toEqual(['mode', 'owner'])
  })

  it('restart prefills from current settings', async () => {
    const s = setup({ runtime: 'builtin', prefsRaw: { prefsVersion: 2, engine: { mode: 'builtin', memory: false }, onboarding: { status: 'done' } } })
    s.store.write({ step: 'firstTask', draft: { memory: 'hindsight', assistantName: 'Ada', tone: 'friendly', business: 'bakery', team: ['writer'], firstMessage: 'hello' }, chosenMode: null })
    const st = await s.svc.restart()
    expect(st).toMatchObject({ status: 'in-progress', step: 'owner', teamCreated: [] })
    expect(st.draft).toEqual({ memory: 'none', assistantName: 'Ada', tone: 'friendly', business: 'bakery', team: [], firstMessage: null })
    expect(s.store.read().chosenMode).toBe('builtin')
    expect(s.relaunch).not.toHaveBeenCalled()
  })

  it('a re-run keeps the model already set on the built-in engine', async () => {
    const s = setup({ runtime: 'builtin', installed: { core: true, memory: true }, prefsRaw: { prefsVersion: 2, engine: { mode: 'builtin' }, onboarding: { status: 'done' } } })
    s.deps.admin.modelInfo = vi.fn(async () => ({ model: 'claude-sonnet-5-5', provider: 'anthropic', effectiveContextLength: 0, capabilities: {}, effort: '' }))
    await s.svc.restart()
    await s.svc.advance({ step: 'owner', ownerName: 'Anna' })
    await s.svc.advance({ step: 'mode', memory: 'hindsight' })
    expect(await s.svc.advance({ step: 'model' })).toMatchObject({ ok: true, state: { step: 'folders' } })
    expect(s.saveKeyAndModel).not.toHaveBeenCalled()
  })

  /** Walks a built-in wizard up to `team`. */
  async function toTeam(s: ReturnType<typeof setup>) {
    await s.svc.advance({ step: 'owner', ownerName: 'Anna' })
    await s.svc.advance({ step: 'mode', memory: 'hindsight' })
    await s.svc.saveKey('anthropic', 'k')
    await s.svc.advance({ step: 'model' })
    await s.svc.advance({ step: 'folders', documentRoot: join(s.home, 'Documents', 'Nisso') })
    await s.svc.advance({ step: 'assistant', assistantName: 'Nisso', tone: 'concise', business: '' })
  }

  it('team step creates the templates once, even when submitted again', async () => {
    const s = setup({ runtime: 'builtin' })
    await toTeam(s)
    const r = await s.svc.advance({ step: 'team', team: ['writer', 'developer'] })
    // The team is the last built-in step: the wizard is done and goes to the home page.
    expect(r).toMatchObject({ ok: true, state: { status: 'done' } })
    expect((s.deps.team!.createBot as ReturnType<typeof vi.fn>).mock.calls.map((c) => (c[0] as CreateBotInput).displayName)).toEqual(['Writer', 'Dev'])
    expect(s.prefs.get().onboarding.status).toBe('done')
    expect(s.deps.firstTask!.createTask).not.toHaveBeenCalled()
  })

  it('an empty team is allowed (Skip)', async () => {
    const s = setup({ runtime: 'builtin' })
    await toTeam(s)
    expect(await codeOf(s.svc.advance({ step: 'team', team: ['chef'] as never }))).toBe('onboarding.wrongStep')
    expect(await s.svc.advance({ step: 'team', team: [] })).toMatchObject({ ok: true, state: { status: 'done' } })
    expect(s.deps.team!.createBot).not.toHaveBeenCalled()
  })

  it('I2: a re-run can be cancelled back to done; only a re-run can', async () => {
    const s = setup({ runtime: 'builtin', installed: { core: true, memory: true }, prefsRaw: { prefsVersion: 2, engine: { mode: 'builtin' }, onboarding: { status: 'done' } } })
    const st = await s.svc.restart()
    expect(st).toMatchObject({ status: 'in-progress', rerun: true })
    await s.svc.advance({ step: 'owner', ownerName: 'G' })
    const after = await s.svc.cancel()
    expect(after.status).toBe('done')
    expect(s.prefs.get().onboarding.status).toBe('done')
    expect(fs.existsSync(s.storeFile)).toBe(false)

    const fresh = setup({ runtime: 'builtin' })
    await fresh.svc.advance({ step: 'owner', ownerName: 'G' })
    expect(await codeOf(fresh.svc.cancel())).toBe('onboarding.wrongStep')
    expect(fresh.prefs.get().onboarding.status).toBe('in-progress')
  })

  it('I2: quitting mid-re-run does not reopen the wizard at the next start', async () => {
    const s = setup({ runtime: 'builtin', installed: { core: true, memory: true }, prefsRaw: { prefsVersion: 2, engine: { mode: 'builtin' }, onboarding: { status: 'done' } } })
    await s.svc.restart()
    await s.svc.advance({ step: 'owner', ownerName: 'G' })
    // Next launch: a new service over the same files.
    const again = new OnboardingService(s.deps)
    again.settle()
    expect(s.prefs.get().onboarding.status).toBe('done')
    expect(fs.existsSync(s.storeFile)).toBe(false)
  })

  it('I2: a re-run on an engine the app no longer uses stays open: that run sets the built-in one up', async () => {
    const s = setup({ runtime: 'builtin', prefsRaw: { prefsVersion: 2, engine: { mode: 'external' }, onboarding: { status: 'in-progress' } } })
    s.store.write({ step: 'owner', draft: (await s.svc.state()).draft, chosenMode: null, rerun: true })
    settleAbandonedRerun(s.prefs, s.store)
    expect(s.prefs.get().onboarding.status).toBe('in-progress')
  })

  it('I5: the first run writes the SOUL; a re-run keeps a hand-edited SOUL unless confirmed', async () => {
    const s = setup({ runtime: 'builtin' })
    await toTeam(s)
    expect(s.admin.saveSoul).toHaveBeenCalledTimes(1)
    const generated = s.admin.saveSoul.mock.calls[0][1]
    // Unchanged since the wizard wrote it: a re-submit overwrites without asking.
    s.admin.soul.mockResolvedValue({ content: generated, exists: true })
    await s.svc.back()
    expect(await s.svc.advance({ step: 'assistant', assistantName: 'Ada', tone: 'friendly', business: '' })).toMatchObject({ ok: true })
    expect(s.admin.saveSoul).toHaveBeenCalledTimes(2)
    // Edited by hand on the Bots page: asks, and "Keep mine" keeps the file.
    s.admin.soul.mockResolvedValue({ content: '# My own soul', exists: true })
    await s.svc.back()
    expect(await s.svc.advance({ step: 'assistant', assistantName: 'Ada', tone: 'friendly', business: '' })).toEqual({ ok: false, confirmRequired: 'soulOverwrite' })
    expect(s.admin.saveSoul).toHaveBeenCalledTimes(2)
    expect(await s.svc.advance({ step: 'assistant', assistantName: 'Ada', tone: 'friendly', business: '', keepSoul: true })).toMatchObject({ ok: true, state: { step: 'team' } })
    expect(s.admin.saveSoul).toHaveBeenCalledTimes(2)
    await s.svc.back()
    expect(await s.svc.advance({ step: 'assistant', assistantName: 'Ada', tone: 'friendly', business: '', confirm: true })).toMatchObject({ ok: true })
    expect(s.admin.saveSoul).toHaveBeenCalledTimes(3)
  })

  it('I6: main refuses the first task and the SOUL write when the runtime is external', async () => {
    const s = setup({ runtime: 'external' })
    s.store.write({ step: 'firstTask', draft: (await s.svc.state()).draft, chosenMode: 'builtin' })
    s.prefs.setOnboardingStatus('in-progress')
    expect(await codeOf(s.svc.sendFirstTask('hi'))).toBe('onboarding.wrongStep')
    expect((s.deps.firstTask!.chat as unknown as { create: ReturnType<typeof vi.fn> }).create).not.toHaveBeenCalled()
    s.store.write({ step: 'assistant', draft: (await s.svc.state()).draft, chosenMode: 'builtin' })
    expect(await codeOf(s.svc.advance({ step: 'assistant', assistantName: 'A', tone: 'concise', business: '' }))).toBe('onboarding.wrongStep')
    expect(s.admin.saveSoul).not.toHaveBeenCalled()
  })

  it('M5: folder and SOUL failures reach the UI as codes', async () => {
    const s = setup({ runtime: 'builtin' })
    await s.svc.advance({ step: 'owner', ownerName: 'G' })
    await s.svc.advance({ step: 'mode', memory: 'hindsight' })
    await s.svc.saveKey('anthropic', 'k')
    await s.svc.advance({ step: 'model' })
    s.deps.mkdir = vi.fn(async () => Promise.reject(new Error(`EACCES: ${s.home}/x`)))
    expect(await codeOf(s.svc.advance({ step: 'folders', documentRoot: join(s.home, 'x') }))).toBe('onboarding.folderInvalid')
    s.deps.mkdir = async () => undefined
    await s.svc.advance({ step: 'folders', documentRoot: join(s.home, 'x') })
    s.admin.saveSoul.mockRejectedValueOnce(new Error('Engine HTTP 500'))
    expect(await codeOf(s.svc.advance({ step: 'assistant', assistantName: 'A', tone: 'concise', business: '' }))).toBe('onboarding.assistantSaveFailed')
  })

  it('M6: re-submitting the same document root keeps its label', async () => {
    const docs = '/tmp/nisso-ob-docs-label'
    const s = setup({ runtime: 'builtin', prefsRaw: { prefsVersion: 2, engine: { mode: 'builtin' }, onboarding: { status: 'pending' }, documentRoots: [{ label: 'Client files', path: docs }] } })
    await s.svc.advance({ step: 'owner', ownerName: 'G' })
    await s.svc.advance({ step: 'mode', memory: 'hindsight' })
    await s.svc.saveKey('openai', 'k')
    await s.svc.advance({ step: 'model' })
    s.deps.mkdir = async () => undefined
    await s.svc.advance({ step: 'folders', documentRoot: docs })
    expect(s.prefs.get().documentRoots[0]).toEqual({ label: 'Client files', path: docs })
  })

  it('M7: ticking memory after the core pack is installed fetches the memory pack', async () => {
    const s = setup({ runtime: 'builtin', installed: { core: true, memory: false } })
    await s.svc.advance({ step: 'owner', ownerName: 'G' })
    await s.svc.advance({ step: 'mode', memory: 'none' })
    expect(s.installEngine).not.toHaveBeenCalled()
    await s.svc.back()
    await s.svc.advance({ step: 'mode', memory: 'hindsight' })
    await vi.waitFor(() => expect(s.installEngine).toHaveBeenCalledWith(['memory']))
  })

  describe('Hindsight is saved only after its pack is in (review I5)', () => {
    const toMode = async (s: ReturnType<typeof setup>) => {
      await s.svc.advance({ step: 'owner', ownerName: 'G' })
    }

    it('a finished download saves hindsight and readies it (LLM config, engine restart)', async () => {
      const installed = { core: false, memory: false }
      let finish: () => void = () => {}
      const s = setup({ runtime: 'builtin', installed, install: () => new Promise<void>((r) => (finish = () => ((installed.core = installed.memory = true), r()))) })
      const ready = vi.fn(async () => undefined)
      s.deps.hindsightReady = ready
      await toMode(s)
      await s.svc.advance({ step: 'mode', memory: 'hindsight' })
      expect(s.prefs.get().engine.memory).toBe('nisso')
      expect((await s.svc.state()).draft.memory).toBe('hindsight')
      finish()
      await vi.waitFor(() => expect(s.prefs.get().engine.memory).toBe('hindsight'))
      expect(ready).toHaveBeenCalledTimes(1)
      expect((await s.svc.state()).memoryNotice).toBeNull()
    })

    it('a failed or cancelled download keeps nisso and says so', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {})
      const s = setup({ runtime: 'builtin', install: async () => { throw new Error('aborted') } })
      const ready = vi.fn()
      s.deps.hindsightReady = ready
      await toMode(s)
      await s.svc.advance({ step: 'mode', memory: 'hindsight' })
      await vi.waitFor(async () => expect((await s.svc.state()).memoryNotice).toBe('hindsightFailed'))
      expect(s.prefs.get().engine.memory).toBe('nisso')
      expect((await s.svc.state()).draft.memory).toBe('nisso')
      expect(ready).not.toHaveBeenCalled()
    })

    it('a pack already in is saved at once', async () => {
      const s = setup({ runtime: 'builtin', installed: { core: true, memory: true } })
      await toMode(s)
      await s.svc.advance({ step: 'mode', memory: 'hindsight' })
      expect(s.prefs.get().engine.memory).toBe('hindsight')
      expect(s.installEngine).not.toHaveBeenCalled()
    })
  })

  describe('memory choice (Task 25)', () => {
    const toMode = async (s: ReturnType<typeof setup>) => {
      await s.svc.advance({ step: 'owner', ownerName: 'G' })
    }

    it('default is nisso and no memory pack requested', async () => {
      const s = setup({ runtime: 'builtin' })
      expect((await s.svc.state()).draft.memory).toBe('nisso')
      await toMode(s)
      await s.svc.advance({ step: 'mode', memory: 'nisso' })
      await vi.waitFor(() => expect(s.installEngine).toHaveBeenCalledWith(['core']))
      expect(s.installEngine.mock.calls.flat(2)).not.toContain('memory')
      expect(s.prefs.get().engine.memory).toBe('nisso')
    })

    it('hindsight requests the memory pack with the core', async () => {
      const s = setup({ runtime: 'builtin' })
      await toMode(s)
      await s.svc.advance({ step: 'mode', memory: 'hindsight' })
      await vi.waitFor(() => expect(s.installEngine).toHaveBeenCalledWith(['core', 'memory']))
    })

    it('cancel returns to the choice with nothing active; a retry after an error installs again', async () => {
      let n = 0
      const s = setup({
        runtime: 'builtin',
        install: async () => {
          if (++n === 1) throw new Error('aborted')
        }
      })
      vi.spyOn(console, 'warn').mockImplementation(() => {})
      await toMode(s)
      await s.svc.advance({ step: 'mode', memory: 'hindsight' })
      await vi.waitFor(() => expect(s.installEngine).toHaveBeenCalledTimes(1))
      await new Promise((r) => setTimeout(r, 0))
      // Back on the mode step the user picks again: nisso now, the core still missing, so only the core comes.
      await s.svc.back()
      expect((await s.svc.state()).step).toBe('mode')
      await s.svc.advance({ step: 'mode', memory: 'nisso' })
      await vi.waitFor(() => expect(s.installEngine).toHaveBeenCalledTimes(2))
      expect(s.installEngine.mock.calls[1][0]).toEqual(['core'])
      expect(s.prefs.get().engine.memory).toBe('nisso')
    })

    it('none writes none and installs only the core', async () => {
      const s = setup({ runtime: 'builtin' })
      await toMode(s)
      await s.svc.advance({ step: 'mode', memory: 'none' })
      expect(s.prefs.get().engine.memory).toBe('none')
      await vi.waitFor(() => expect(s.installEngine).toHaveBeenCalledWith(['core']))
    })

    it('never downloads the local embedder on its own, whatever the provider (owner decision 2026-12-11)', async () => {
      for (const provider of ['anthropic', 'openai', 'openrouter'] as const) {
        const s = setup({ runtime: 'builtin', installed: { core: true, memory: true } })
        await toMode(s)
        await s.svc.advance({ step: 'mode', memory: 'nisso' })
        await s.svc.saveKey(provider, 'k')
        await s.svc.advance({ step: 'model' })
        await new Promise((r) => setTimeout(r, 0))
        expect(s.installEngine.mock.calls.some((c) => c[0].includes('memory-local'))).toBe(false)
      }
    })

  })

  it('M8: concurrent team advances create the bots once', async () => {
    const s = setup({ runtime: 'builtin' })
    await toTeam(s)
    await Promise.all([s.svc.advance({ step: 'team', team: ['writer'] }), s.svc.advance({ step: 'team', team: ['writer'] })].map((p) => p.catch(() => null)))
    expect(s.deps.team!.createBot).toHaveBeenCalledTimes(1)
  })

  it('restart is refused unless the wizard is done', async () => {
    const s = setup({ runtime: 'builtin' })
    expect(await codeOf(s.svc.restart())).toBe('onboarding.wrongStep')
    expect(await codeOf(s.svc.restart())).toBe('onboarding.wrongStep')
    expect(s.store.read().rerun).toBeUndefined()
  })

  it('cancelling a re-run does not announce a finish; a real finish does', async () => {
    const s = setup({ runtime: 'builtin', installed: { core: true, memory: true }, prefsRaw: { prefsVersion: 2, engine: { mode: 'builtin' }, onboarding: { status: 'done' } } })
    const finished = vi.fn()
    s.svc.on('finished', finished)
    await s.svc.restart()
    await s.svc.cancel()
    expect(finished).not.toHaveBeenCalled()
    await s.svc.restart()
    await s.svc.advance({ step: 'owner', ownerName: 'G' })
    await s.svc.advance({ step: 'mode', memory: 'hindsight' })
    await s.svc.saveKey('openai', 'k')
    await s.svc.advance({ step: 'model' })
    await s.svc.advance({ step: 'folders', documentRoot: join(s.home, 'Docs') })
    await s.svc.advance({ step: 'assistant', assistantName: 'x', tone: 'concise', business: '' })
    await s.svc.advance({ step: 'team', team: [] })
    expect(finished).toHaveBeenCalledTimes(1)
  })

  it('settleAbandonedRerun works on the files alone (startup, before the home writers read the status)', async () => {
    const s = setup({ runtime: 'builtin', installed: { core: true, memory: true }, prefsRaw: { prefsVersion: 2, engine: { mode: 'builtin' }, onboarding: { status: 'done' } } })
    await s.svc.restart()
    expect(s.prefs.get().onboarding.status).toBe('in-progress')
    settleAbandonedRerun(s.prefs, s.store)
    expect(s.prefs.get().onboarding.status).toBe('done')
    // A first run in progress is left alone.
    const f = setup({ runtime: 'builtin' })
    await f.svc.advance({ step: 'owner', ownerName: 'G' })
    settleAbandonedRerun(f.prefs, f.store)
    expect(f.prefs.get().onboarding.status).toBe('in-progress')
  })
})

describe('subscription sign-in on the model step', () => {
  const toModel = async (s: ReturnType<typeof setup>) => {
    await s.svc.advance({ step: 'owner', ownerName: 'G' })
    await s.svc.advance({ step: 'mode', memory: 'none' })
  }
  const withSub = (loggedIn: boolean) => {
    const s = setup({ runtime: 'builtin' })
    const claude = {
      status: vi.fn(async () => ({ installed: true, outdated: false, loggedIn, plan: loggedIn ? 'Claude Max' : '', version: '2.1.346' })),
      login: vi.fn(async () => ({ installed: true, outdated: false, loggedIn: true, plan: 'Claude Max', version: '2.1.346' })),
      cancel: vi.fn(),
      loginUrl: vi.fn(() => null),
      submitCode: vi.fn(() => true)
    }
    const useSubscription = vi.fn(async (provider: string) => ({ provider, model: 'claude-sonnet-5-5' }))
    const device = { start: vi.fn(async () => ({ sessionId: 's1', userCode: 'AB', verificationUrl: 'https://x', expiresIn: 900 })), poll: vi.fn(async () => 'approved' as const), cancel: vi.fn(async () => undefined) }
    const svc = new OnboardingService({ ...s.deps, claude, useSubscription, device })
    return { ...s, svc, claude, useSubscription, device }
  }

  it('outside the model step every sign-in call is refused', async () => {
    const s = withSub(true)
    expect(await codeOf(s.svc.claudeLogin())).toBe('onboarding.wrongStep')
    expect(await codeOf(s.svc.deviceStart('openai-codex'))).toBe('onboarding.wrongStep')
    expect(await codeOf(s.svc.useSubscription('openai-codex'))).toBe('onboarding.wrongStep')
    expect(() => s.svc.claudeLoginCode('abc123def456')).toThrow()
    expect(s.claude.submitCode).not.toHaveBeenCalled()
  })

  it('the Claude subscription needs the engine login; then it sets the model and the step can go on', async () => {
    const out = withSub(false)
    await toModel(out)
    expect(await codeOf(out.svc.useSubscription('claude-subscription-directsdk-experimental'))).toBe('onboarding.claudeNotLoggedIn')
    expect(out.useSubscription).not.toHaveBeenCalled()

    const s = withSub(true)
    await toModel(s)
    expect(await s.svc.useSubscription('claude-subscription-directsdk-experimental')).toEqual({ provider: 'claude-subscription-directsdk-experimental', model: 'claude-sonnet-5-5' })
    expect(await s.svc.advance({ step: 'model' })).toMatchObject({ ok: true, state: { step: 'folders' } })
  })

  it('leaving the model step ends a running Claude login', async () => {
    const s = withSub(true)
    await toModel(s)
    await s.svc.back()
    expect(s.claude.cancel).toHaveBeenCalled()
  })

  it('ChatGPT: device start and poll pass through on the model step', async () => {
    const s = withSub(true)
    await toModel(s)
    expect(await s.svc.deviceStart('openai-codex')).toMatchObject({ userCode: 'AB' })
    expect(await s.svc.devicePoll('openai-codex', 's1')).toBe('approved')
    await s.svc.deviceCancel('s1')
    expect(s.device.cancel).toHaveBeenCalledWith('s1')
  })
})

describe('the import step', () => {
  const PERSONA = '# Imported persona\r\nSpeaks like a pirate.\n'
  const draft = { memory: 'nisso', assistantName: 'Nisso', tone: null, business: '', team: [], firstMessage: null } as const
  function withImport(o: { offered?: boolean; step?: string } = {}) {
    const s = setup({ runtime: 'builtin', installed: { core: true, memory: true }, prefsRaw: { prefsVersion: 2, engine: { mode: 'builtin' }, onboarding: { status: 'in-progress' } } })
    let offered = o.offered ?? true
    let soul: Buffer | null = null
    const soulFile = new StateFile(join(s.userData, 'onboarding-soul.json'))
    const svc = new OnboardingService({ ...s.deps, importOffered: () => offered, mainSoul: () => soul })
    fs.writeFileSync(s.storeFile, JSON.stringify({ step: o.step ?? 'model', draft, chosenMode: 'builtin' }))
    return {
      ...s, svc, soulFile,
      offer: (on: boolean) => void (offered = on),
      /** What an import does with the main agent's persona. */
      importPersona: (text = PERSONA) => {
        markImportedPersona(soulFile, text)
        soul = Buffer.from(text)
        s.admin.soul.mockResolvedValue({ content: text.replaceAll('\r\n', '\n'), exists: true })
      },
      edit: (text: string) => {
        soul = Buffer.from(text)
        s.admin.soul.mockResolvedValue({ content: text, exists: true })
      }
    }
  }
  const ASSISTANT = { step: 'assistant', assistantName: 'Ada', tone: 'friendly', business: 'bakery' } as const

  it('with no source the steps list has no import and model leads to folders', async () => {
    const s = withImport({ offered: false })
    expect((await s.svc.state()).steps).toEqual(['owner', 'mode', 'model', 'folders', 'assistant', 'team'])
    await s.svc.saveKey('anthropic', 'k')
    expect(await s.svc.advance({ step: 'model' })).toMatchObject({ ok: true, state: { step: 'folders' } })
    expect((await s.svc.back()).step).toBe('model')
    expect(await codeOf(s.svc.advance({ step: 'import' }))).toBe('onboarding.wrongStep')
  })

  it('with a source it comes after the model, and leads to the folders', async () => {
    const s = withImport()
    await s.svc.saveKey('anthropic', 'k')
    expect(await s.svc.advance({ step: 'model' })).toMatchObject({ ok: true, state: { step: 'import' } })
    expect((await s.svc.state()).steps).toContain('import')
    expect(await s.svc.advance({ step: 'import' })).toMatchObject({ ok: true, state: { step: 'folders', importedPersona: false } })
    expect((await s.svc.back()).step).toBe('import')
  })

  it('a run stored on import whose source is gone resumes on folders', async () => {
    const s = withImport({ step: 'import' })
    expect((await s.svc.state()).step).toBe('import')
    s.offer(false)
    expect((await s.svc.state()).step).toBe('folders')
    expect((await s.svc.back()).step).toBe('model')
  })

  it('a run stored by a version without the import step goes on where it was', async () => {
    const s = withImport({ step: 'assistant' })
    expect(await s.svc.state()).toMatchObject({ step: 'assistant', importedPersona: false, draft: { assistantName: 'Nisso' } })
  })

  it('after a persona import the assistant step without confirm keeps SOUL.md on a first run', async () => {
    const s = withImport({ step: 'assistant' })
    s.importPersona()
    expect((await s.svc.state()).importedPersona).toBe(true)
    // Only the name is asked for then.
    expect(await s.svc.advance({ step: 'assistant', assistantName: 'Ada' })).toMatchObject({ ok: true, state: { step: 'team', importedPersona: true, draft: { assistantName: 'Ada', tone: null } } })
    expect(s.admin.saveSoul).not.toHaveBeenCalled()
    expect(s.admin.renameProfile).toHaveBeenCalledWith('default', 'Ada')
    await s.svc.back()
    expect(await codeOf(s.svc.advance({ step: 'assistant', assistantName: ' ' }))).toBe('onboarding.assistantInvalid')
  })

  it('with confirm it writes the new one', async () => {
    const s = withImport({ step: 'assistant' })
    s.importPersona()
    expect(await codeOf(s.svc.advance({ step: 'assistant', assistantName: 'Ada', confirm: true }))).toBe('onboarding.assistantInvalid')
    expect(await s.svc.advance({ ...ASSISTANT, confirm: true })).toMatchObject({ ok: true, state: { importedPersona: false } })
    expect(s.admin.saveSoul).toHaveBeenCalledTimes(1)
    // It is the wizard's own from here on.
    s.edit(s.admin.saveSoul.mock.calls[0][1])
    await s.svc.back()
    expect(await s.svc.advance(ASSISTANT)).toMatchObject({ ok: true })
    expect(s.admin.saveSoul).toHaveBeenCalledTimes(2)
  })

  it('an imported persona that was edited since is not overwritten unasked either', async () => {
    const s = withImport({ step: 'assistant' })
    s.importPersona()
    s.edit('# Changed by hand')
    expect((await s.svc.state()).importedPersona).toBe(false)
    expect(await s.svc.advance(ASSISTANT)).toEqual({ ok: false, confirmRequired: 'soulOverwrite' })
    expect(s.admin.saveSoul).not.toHaveBeenCalled()
  })

  it('the memory is final once a chosen Hindsight is in, or has failed', async () => {
    const installed = { core: true, memory: false }
    let finish: () => void = () => {}
    const s = setup({ runtime: 'builtin', installed, install: () => new Promise<void>((r) => (finish = () => ((installed.memory = true), r()))) })
    await s.svc.advance({ step: 'owner', ownerName: 'G' })
    await s.svc.advance({ step: 'mode', memory: 'hindsight' })
    const seen = vi.fn()
    const memory = s.svc.memoryBackend().then((m) => (seen(m), m))
    await vi.waitFor(() => expect(s.installEngine).toHaveBeenCalled())
    expect(seen).not.toHaveBeenCalled()
    finish()
    expect(await memory).toBe('hindsight')
    expect(await s.svc.memoryBackend()).toBe('hindsight')
  })
})
