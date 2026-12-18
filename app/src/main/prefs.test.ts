// @vitest-environment node
import { describe, it, expect, afterEach, vi } from 'vitest'
import { OLD_DOCS_PLACE_LABEL } from '../shared/legacy-names'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Prefs, configureLoginItemOnce, createAppPrefs, onBotsAnswerChanged, questionsSwitch, currentBotsAnswerQuestions, onKanbanChanged, kanbanSwitch, currentKanban, onOwnerNameChanged, currentLanguage, currentOwnerName, startHidden, setCurrentPrefs } from './prefs'
import { StateFile } from './state-file'
import type { PrefsEnv } from './prefs'
import { APP_NAMES } from '../shared/coexist'

const dirs: string[] = []
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }) })
function file(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'prefs-'))
  dirs.push(d)
  return path.join(d, 'prefs.json')
}

describe('Prefs', () => {
  it('defaults notificationsEnabled to true and persists changes', () => {
    const f = file()
    const p = new Prefs(new StateFile(f))
    expect(p.get().notificationsEnabled).toBe(true)
    p.set({ notificationsEnabled: false })
    expect(new Prefs(new StateFile(f)).get().notificationsEnabled).toBe(false)
  })

  it('ignores garbage on disk', () => {
    const f = file()
    fs.writeFileSync(f, '"nope"')
    expect(new Prefs(new StateFile(f)).get()).toMatchObject({ notificationsEnabled: true, loginItemConfigured: false, mobileEnabled: false, mobilePublic: false, briefTime: '08:00', hiddenBots: [], pausedBots: {} })
  })

  it('mobilePublic: defaults to off, only a real boolean turns it on, and persists', () => {
    const f = file()
    expect(new Prefs(new StateFile(f)).get().mobilePublic).toBe(false)
    fs.writeFileSync(f, JSON.stringify({ mobilePublic: 'yes' }))
    expect(new Prefs(new StateFile(f)).get().mobilePublic).toBe(false)
    fs.writeFileSync(f, JSON.stringify({ mobilePublic: true }))
    const p = new Prefs(new StateFile(f))
    expect(p.get().mobilePublic).toBe(true)
    p.set({ mobilePublic: false })
    expect(new Prefs(new StateFile(f)).get().mobilePublic).toBe(false)
  })

  it('pausedBots: keeps valid entries, drops broken ones, persists', () => {
    const f = file()
    fs.writeFileSync(f, JSON.stringify({ pausedBots: { sage: { at: 5, jobs: ['j1', 2, 'j2'] }, bad: { at: 'x', jobs: [] }, worse: 3, '': { at: 1, jobs: [] } } }))
    const p = new Prefs(new StateFile(f))
    expect(p.get().pausedBots).toEqual({ sage: { at: 5, jobs: ['j1', 'j2'] } })
    p.set({ pausedBots: { ...p.get().pausedBots, nim: { at: 9, jobs: [] } } })
    expect(new Prefs(new StateFile(f)).get().pausedBots).toEqual({ sage: { at: 5, jobs: ['j1', 'j2'] }, nim: { at: 9, jobs: [] } })
  })

  it('autoDownloadUpdates: on by default, a stored boolean is kept, anything else is the default', () => {
    const f = file()
    expect(new Prefs(new StateFile(f)).get().autoDownloadUpdates).toBe(true)
    const p = new Prefs(new StateFile(f))
    p.set({ autoDownloadUpdates: false })
    expect(new Prefs(new StateFile(f)).get().autoDownloadUpdates).toBe(false)
    const g = file()
    fs.writeFileSync(g, JSON.stringify({ autoDownloadUpdates: 'no' }))
    expect(new Prefs(new StateFile(g)).get().autoDownloadUpdates).toBe(true)
  })

  it('pausedBots is not a garbage dict', () => {
    const f = file()
    fs.writeFileSync(f, JSON.stringify({ pausedBots: ['sage'] }))
    expect(new Prefs(new StateFile(f)).get().pausedBots).toEqual({})
  })
})

describe('configureLoginItemOnce', () => {
  it('sets the login item on first launch only', () => {
    const p = new Prefs(new StateFile(file()))
    const set = vi.fn()
    configureLoginItemOnce(p, false, set)
    configureLoginItemOnce(p, false, set)
    expect(set).toHaveBeenCalledTimes(1)
    expect(set).toHaveBeenCalledWith({ openAtLogin: true, openAsHidden: true })
    expect(p.get().loginItemConfigured).toBe(true)
  })

  it('never touches the login item in dev', () => {
    const p = new Prefs(new StateFile(file()))
    const set = vi.fn()
    configureLoginItemOnce(p, true, set)
    expect(set).not.toHaveBeenCalled()
    expect(p.get().loginItemConfigured).toBe(false)
  })
})

describe('startHidden', () => {
  it('is true only when launched as a login item', () => {
    expect(startHidden({ wasOpenedAtLogin: true })).toBe(true)
    expect(startHidden({ wasOpenedAtLogin: false })).toBe(false)
    expect(startHidden({})).toBe(false)
    expect(startHidden(undefined)).toBe(false)
  })
})

describe('briefTime', () => {
  it('defaults to 08:00', () => {
    expect(new Prefs(new StateFile(file())).get().briefTime).toBe('08:00')
  })

  it('an invalid stored briefTime falls back to 08:00', () => {
    const f = file()
    fs.writeFileSync(f, JSON.stringify({ briefTime: '25:99' }))
    expect(new Prefs(new StateFile(f)).get().briefTime).toBe('08:00')
  })

  it('set ignores 25:00 and accepts the empty string', () => {
    const p = new Prefs(new StateFile(file()))
    const ap = createAppPrefs(p, { available: false, get: () => false, set: vi.fn() })
    expect(ap.set({ briefTime: '25:00' }).briefTime).toBe('08:00')
    expect(ap.set({ briefTime: '07:15' }).briefTime).toBe('07:15')
    expect(ap.set({ briefTime: '' }).briefTime).toBe('')
  })
})

describe('createAppPrefs', () => {
  it('notifies owner-name listeners only when the name changes', () => {
    const p = new Prefs(new StateFile(file()))
    const ap = createAppPrefs(p, { available: false, get: () => false, set: vi.fn() })
    const fn = vi.fn()
    const off = onOwnerNameChanged(fn)
    ap.set({ ownerName: 'Alex' })
    ap.set({ ownerName: 'Alex', briefTime: '07:00' })
    expect(fn).toHaveBeenCalledTimes(1)
    off()
    ap.set({ ownerName: 'Bob' })
    expect(fn).toHaveBeenCalledTimes(1)
  })

  const login = (available: boolean, open = false) => {
    const state = { open }
    return { state, port: { available, get: () => state.open, set: vi.fn((o: boolean) => { state.open = o }) } }
  }

  it('reads notifications from prefs and the login item from the system', () => {
    const p = new Prefs(new StateFile(file()))
    const { port } = login(true, true)
    expect(createAppPrefs(p, port).get()).toMatchObject({ launchAtLogin: true, launchAtLoginAvailable: true, notificationsEnabled: true, briefTime: '08:00', hiddenBots: [] })
  })

  it('sets notificationsEnabled in prefs (the notify path reads it) and the login item when available', () => {
    const p = new Prefs(new StateFile(file()))
    const { port } = login(true)
    const ap = createAppPrefs(p, port)
    expect(ap.set({ notificationsEnabled: false, launchAtLogin: true })).toMatchObject({ launchAtLogin: true, launchAtLoginAvailable: true, notificationsEnabled: false, briefTime: '08:00', hiddenBots: [] })
    expect(p.get().notificationsEnabled).toBe(false)
    expect(port.set).toHaveBeenCalledWith(true)
    // An explicit choice also stops the first-launch auto-registration.
    expect(p.get().loginItemConfigured).toBe(true)
  })

  it('never touches the login item when not packaged or not in Applications', () => {
    const p = new Prefs(new StateFile(file()))
    const { port } = login(false)
    const out = createAppPrefs(p, port).set({ launchAtLogin: true })
    expect(port.set).not.toHaveBeenCalled()
    expect(out).toMatchObject({ launchAtLogin: false, launchAtLoginAvailable: false, notificationsEnabled: true, briefTime: '08:00', hiddenBots: [] })
  })

  it('ignores non-boolean values', () => {
    const p = new Prefs(new StateFile(file()))
    const { port } = login(true)
    createAppPrefs(p, port).set({ notificationsEnabled: 'no' as never, launchAtLogin: 1 as never })
    expect(p.get().notificationsEnabled).toBe(true)
    expect(port.set).not.toHaveBeenCalled()
  })
})

describe('hiddenBots', () => {
  it('defaults to none, persists, de-duplicates and drops junk', () => {
    const f = file()
    const p = new Prefs(new StateFile(f))
    expect(p.get().hiddenBots).toEqual([])
    p.set({ hiddenBots: ['nim', 'nim', 'sage'] })
    expect(new Prefs(new StateFile(f)).get().hiddenBots).toEqual(['nim', 'sage'])
    fs.writeFileSync(f, JSON.stringify({ hiddenBots: ['a', 3, '', null] }))
    expect(new Prefs(new StateFile(f)).get().hiddenBots).toEqual(['a'])
  })
  it('the app prefs expose and set it', () => {
    const prefs = new Prefs(new StateFile(file()))
    const ap = createAppPrefs(prefs, { available: false, get: () => false, set: () => {} })
    expect(ap.get().hiddenBots).toEqual([])
    expect(ap.set({ hiddenBots: ['nim'] }).hiddenBots).toEqual(['nim'])
  })
})

describe('primaryBot', () => {
  it('follows a rename, and is the main bot again when it is deleted', () => {
    const prefs = new Prefs(new StateFile(file()))
    prefs.botRenamed('default', 'Bob')
    expect(prefs.get().primaryBot).toBe('default')
    prefs.set({ primaryBot: 'sage' })
    prefs.botRenamed('nim', 'coder')
    prefs.botDeleted('nim')
    expect(prefs.get().primaryBot).toBe('sage')
    prefs.botRenamed('sage', 'coder')
    expect(prefs.get().primaryBot).toBe('coder')
    prefs.botDeleted('coder')
    expect(prefs.get().primaryBot).toBe('default')
  })
  it('the main bot until another one is chosen, which persists; junk and a share are no choice', () => {
    const f = file()
    const prefs = new Prefs(new StateFile(f))
    const ap = createAppPrefs(prefs, { available: false, get: () => false, set: () => {} })
    expect(ap.get().primaryBot).toBe('default')
    expect(ap.set({ primaryBot: 'nim' }).primaryBot).toBe('nim')
    for (const bad of ['', 3, null, '../x', 'share-0123456789abcdef']) expect(ap.set({ primaryBot: bad as never }).primaryBot).toBe('nim')
    expect(new Prefs(new StateFile(f)).get().primaryBot).toBe('nim')
    expect(ap.set({ primaryBot: 'default' }).primaryBot).toBe('default')
    fs.writeFileSync(f, JSON.stringify({ primaryBot: ['x'] }))
    expect(new Prefs(new StateFile(f)).get().primaryBot).toBe('default')
  })
})

describe('botsAnswerQuestions', () => {
  const ap = (f: string) => createAppPrefs(new Prefs(new StateFile(f)), { available: false, get: () => false, set: () => {} })
  it('absent counts as off and stays absent when another setting is saved; a non-boolean is dropped', () => {
    const f = file()
    const a = ap(f)
    expect(a.get().botsAnswerQuestions).toBeUndefined()
    a.set({ primaryBot: 'nim' })
    expect(JSON.parse(fs.readFileSync(f, 'utf8'))).not.toHaveProperty('botsAnswerQuestions')
    for (const bad of ['yes', 1, null, {}]) expect(a.set({ botsAnswerQuestions: bad as never }).botsAnswerQuestions).toBeUndefined()
    fs.writeFileSync(f, JSON.stringify({ botsAnswerQuestions: 'true' }))
    expect(new Prefs(new StateFile(f)).get().botsAnswerQuestions).toBeUndefined()
    expect(JSON.parse(fs.readFileSync(f, 'utf8'))).not.toHaveProperty('botsAnswerQuestions')
  })
  it('is saved both ways, and the listeners hear only a real change', () => {
    const f = file()
    const prefs = new Prefs(new StateFile(f))
    setCurrentPrefs(prefs)
    const a = createAppPrefs(prefs, { available: false, get: () => false, set: () => {} })
    const heard = vi.fn()
    const off = onBotsAnswerChanged(heard)
    expect(currentBotsAnswerQuestions()).toBe(false)
    expect(a.set({ botsAnswerQuestions: true }).botsAnswerQuestions).toBe(true)
    expect(currentBotsAnswerQuestions()).toBe(true)
    expect(new Prefs(new StateFile(f)).get().botsAnswerQuestions).toBe(true)
    a.set({ botsAnswerQuestions: true })
    a.set({ primaryBot: 'nim' })
    expect(heard).toHaveBeenCalledTimes(1)
    expect(a.set({ botsAnswerQuestions: false }).botsAnswerQuestions).toBe(false)
    expect(heard).toHaveBeenCalledTimes(2)
    off()
    a.set({ botsAnswerQuestions: true })
    expect(heard).toHaveBeenCalledTimes(2)
  })
  it('set by the sync it is saved and heard as from the settings, whose window is told too; never chosen is null', () => {
    const f = file()
    const prefs = new Prefs(new StateFile(f))
    const shown = vi.fn()
    const a = createAppPrefs(prefs, { available: false, get: () => false, set: () => {} }, undefined, undefined, undefined, shown)
    const heard = vi.fn()
    const off = onBotsAnswerChanged(heard)
    const server = questionsSwitch(prefs)
    expect(server.get()).toBeNull()
    server.set(true)
    expect([server.get(), new Prefs(new StateFile(f)).get().botsAnswerQuestions]).toEqual([true, true])
    expect(heard).toHaveBeenCalledTimes(1)
    questionsSwitch(prefs, a).set(false)
    expect(server.get()).toBe(false)
    expect(heard).toHaveBeenCalledTimes(2)
    expect(shown).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ botsAnswerQuestions: false }))
    off()
  })
})

describe('newChatBot', () => {
  it('a lent bot is kept beside the primary one until an own bot is chosen; junk is no choice', () => {
    const f = file()
    const ap = createAppPrefs(new Prefs(new StateFile(f)), { available: false, get: () => false, set: () => {} })
    const lent = { connection: '0123456789abcdef', share: 'aaaa000000000001' }
    ap.set({ primaryBot: 'nim' })
    expect(ap.get().newChatBot).toBeUndefined()
    expect(ap.set({ newChatBot: lent })).toMatchObject({ primaryBot: 'nim', newChatBot: lent })
    for (const bad of ['', 'nim', 3, null, {}, { connection: 'x', share: 'y' }, { connection: lent.connection, share: 'a b' }, { connection: lent.connection }]) expect(ap.set({ newChatBot: bad as never }).newChatBot).toEqual(lent)
    expect(new Prefs(new StateFile(f)).get().newChatBot).toEqual(lent)
    expect(ap.set({ primaryBot: 'nim' }).newChatBot).toBeUndefined()
    expect(new Prefs(new StateFile(f)).get().newChatBot).toBeUndefined()
    fs.writeFileSync(f, JSON.stringify({ newChatBot: 'nim' }))
    expect(new Prefs(new StateFile(f)).get().newChatBot).toBeUndefined()
  })
})

describe('language, owner and document roots', () => {
  const HOME = '/Users/u'
  const env = { home: HOME, osLocale: () => 'hu-HU', fullName: () => 'Kovács Anna' }
  const APP_ROOTS = [{ label: APP_NAMES.documentsFolder, path: `/Users/u/Documents/${APP_NAMES.documentsFolder}` }]
  const noLogin = { available: false, get: () => false, set: () => {} }
  const onDisk = (f: string) => JSON.parse(fs.readFileSync(f, 'utf8'))

  it('fresh install gets clean defaults', () => {
    const f = file()
    const d = new Prefs(new StateFile(f), env).get()
    expect(d.documentRoots).toEqual([{ label: APP_NAMES.documentsFolder, path: `/Users/u/Documents/${APP_NAMES.documentsFolder}` }])
    expect(d.language).toBe('en')
    expect(d.prefsVersion).toBe(2)
    expect(d.ownerName).toBe('Anna')
    expect(fs.existsSync(f)).toBe(true)
    expect(onDisk(f)).toMatchObject({ prefsVersion: 2, language: 'en', documentRoots: d.documentRoots })
  })

  describe('legacy tool-alias slug', () => {
    // No install overlay pin: the public build's frozen-prefs behaviour.
    const unpinned = { ...env, aliasSlugPin: null }
    const appPrefs = (f: string, e: Partial<PrefsEnv> = unpinned) => {
      const p = new Prefs(new StateFile(f), e)
      return { p, ap: createAppPrefs(p, noLogin) }
    }
    const PRE_26 = { notificationsEnabled: true, loginItemConfigured: true, mobileEnabled: false, mobilePublic: false, briefTime: '08:00', hiddenBots: [] }

    it('an existing install without one freezes it from the owner name at load, and a rename never changes it', () => {
      const f = file()
      fs.writeFileSync(f, JSON.stringify({ prefsVersion: 2, ownerName: 'Anna', engine: { mode: 'external' } }))
      const { p, ap } = appPrefs(f)
      expect(onDisk(f).toolAliasSlug).toBe('anna') // stored at load, before any tool is resolved
      ap.set({ ownerName: 'Penny' })
      expect(p.get().ownerName).toBe('Penny')
      expect(p.toolAliasSlug()).toBe('anna')
      expect(new Prefs(new StateFile(f), unpinned).toolAliasSlug()).toBe('anna')
    })

    it('a pre-26 file (no ownerName, no version) freezes the slug of the default owner name at load', () => {
      const f = file()
      fs.writeFileSync(f, JSON.stringify(PRE_26))
      const { p, ap } = appPrefs(f)
      expect(onDisk(f).toolAliasSlug).toBe('anna')
      ap.set({ ownerName: 'Penny' })
      expect(p.toolAliasSlug()).toBe('anna')
    })

    it('a fresh install freezes `owner` (no aliases), whatever name it gets later', () => {
      const f = file()
      const { p, ap } = appPrefs(f)
      expect(onDisk(f).toolAliasSlug).toBe('owner')
      ap.set({ ownerName: 'Penny' })
      expect(p.toolAliasSlug()).toBe('owner')
      expect(new Prefs(new StateFile(f), unpinned).toolAliasSlug()).toBe('owner')
    })

    it('an existing install whose name folds to nothing gets `owner`, frozen too', () => {
      const f = file()
      fs.writeFileSync(f, JSON.stringify({ prefsVersion: 2, ownerName: '—', engine: { mode: 'external' } }))
      const { p, ap } = appPrefs(f)
      expect(p.toolAliasSlug()).toBe('owner')
      ap.set({ ownerName: 'Penny' })
      expect(p.toolAliasSlug()).toBe('owner')
    })

    it("an install's pin wins over prefs and derivation, on fresh and existing files alike", () => {
      const pinned = { ...env, aliasSlugPin: 'pinned' }
      const f = file()
      expect(appPrefs(f, pinned).p.toolAliasSlug()).toBe('pinned')
      const g = file()
      fs.writeFileSync(g, JSON.stringify({ prefsVersion: 2, ownerName: 'Anna', engine: { mode: 'external' }, toolAliasSlug: 'anna' }))
      expect(appPrefs(g, pinned).p.toolAliasSlug()).toBe('pinned')
    })

    it('app prefs never set it (Mac or phone patch); an invalid stored value is derived again', () => {
      const f = file()
      fs.writeFileSync(f, JSON.stringify({ prefsVersion: 2, ownerName: 'Anna', engine: { mode: 'external' }, toolAliasSlug: 'anna' }))
      const { p, ap } = appPrefs(f)
      ap.set({ toolAliasSlug: 'evil' } as never)
      expect(p.toolAliasSlug()).toBe('anna')
      const g = file()
      fs.writeFileSync(g, JSON.stringify({ prefsVersion: 2, ownerName: 'Anna', engine: { mode: 'external' }, toolAliasSlug: 'Bad Slug!' }))
      expect(new Prefs(new StateFile(g), unpinned).toolAliasSlug()).toBe('anna')
    })
  })

  it("legacy prefs migrate to today's places", () => {
    const f = file()
    fs.writeFileSync(f, JSON.stringify({ notificationsEnabled: false }))
    const d = new Prefs(new StateFile(f), env).get()
    expect(d.documentRoots).toEqual(APP_ROOTS)
    expect(d.notificationsEnabled).toBe(false)
    expect(d.prefsVersion).toBe(2)
    expect(onDisk(f)).toMatchObject({ prefsVersion: 2, notificationsEnabled: false, documentRoots: APP_ROOTS })
  })

  it('a legacy (pre-26) prefs file keeps every value and gets the owner from the account name', () => {
    const f = file()
    const legacy = { notificationsEnabled: true, loginItemConfigured: true, mobileEnabled: true, mobilePublic: false, briefTime: '07:30', hiddenBots: ['sage'] }
    fs.writeFileSync(f, JSON.stringify(legacy))
    const d = new Prefs(new StateFile(f), env).get()
    expect(d).toEqual({ primaryBot: 'default', ...legacy, language: 'auto', theme: 'system', edgeTab: true, edgeGlass: 80, autoDownloadUpdates: true, ownerName: 'Anna', documentRoots: APP_ROOTS, prefsVersion: 2, pausedBots: {}, engine: { mode: null, memory: 'nisso' }, onboarding: { status: 'pending' }, toolAliasSlug: 'anna' })
  })

  it("an existing but unparsable prefs file is legacy, not fresh", () => {
    const f = file()
    fs.writeFileSync(f, '{"notificationsEnabled": fal')
    const d = new Prefs(new StateFile(f), env).get()
    expect(d.documentRoots).toEqual(APP_ROOTS)
    expect(d.prefsVersion).toBe(2)
    expect(onDisk(f)).toMatchObject({ prefsVersion: 2, documentRoots: APP_ROOTS })
  })

  it("legacy prefs with junk fields migrate to today's places", () => {
    const f = file()
    fs.writeFileSync(f, JSON.stringify({ documentRoots: 'x', language: 7, ownerName: '' }))
    const d = new Prefs(new StateFile(f), env).get()
    expect(d.documentRoots).toEqual(APP_ROOTS)
    expect(d.language).toBe('auto')
    expect(d.ownerName).toBe('Anna')
  })

  it('versioned prefs are not re-migrated', () => {
    const f = file()
    const p = new Prefs(new StateFile(f), env)
    const mine = [{ label: 'Work', path: '/Volumes/work' }]
    p.set({ documentRoots: mine, language: 'en', ownerName: 'Penny' })
    const again = new Prefs(new StateFile(f), env).get()
    expect(again.documentRoots).toEqual(mine)
    expect(again.language).toBe('en')
    expect(again.ownerName).toBe('Penny')
    expect(again.prefsVersion).toBe(2)
  })

  it('an empty documentRoots list survives a restart', () => {
    const f = file()
    new Prefs(new StateFile(f), env).set({ documentRoots: [] })
    expect(new Prefs(new StateFile(f), env).get().documentRoots).toEqual([])
  })

  it('app prefs expose language, the resolved language, owner and roots', () => {
    const ap = createAppPrefs(new Prefs(new StateFile(file()), env), noLogin)
    expect(ap.get()).toMatchObject({ language: 'en', languageResolved: 'en', ownerName: 'Anna', documentRoots: [{ label: APP_NAMES.documentsFolder, path: `/Users/u/Documents/${APP_NAMES.documentsFolder}` }] })
    ap.set({ language: 'auto' })
    expect(ap.get()).toMatchObject({ language: 'auto', languageResolved: 'hu' })
  })

  it('set: language accepts auto/hu/en only and reports a change of the resolved language', () => {
    const onLanguage = vi.fn()
    const f = file()
    fs.writeFileSync(f, JSON.stringify({ prefsVersion: 2, language: 'auto' }))
    const ap = createAppPrefs(new Prefs(new StateFile(f), env), noLogin, onLanguage)
    expect(ap.set({ language: 'de' as never }).language).toBe('auto')
    expect(ap.set({ language: 'hu' }).language).toBe('hu')
    expect(onLanguage).not.toHaveBeenCalled() // auto on a hu Mac already resolved to hu
    const out = ap.set({ language: 'en' })
    expect(out).toMatchObject({ language: 'en', languageResolved: 'en' })
    expect(onLanguage).toHaveBeenCalledTimes(1)
    expect(onLanguage).toHaveBeenCalledWith('en')
    ap.set({ language: 'en' })
    expect(onLanguage).toHaveBeenCalledTimes(1)
    ap.set({ language: 'auto' })
    expect(onLanguage).toHaveBeenLastCalledWith('hu')
  })

  it('set: ownerName is trimmed and must be 1..60 characters', () => {
    const ap = createAppPrefs(new Prefs(new StateFile(file()), env), noLogin)
    expect(ap.set({ ownerName: '  Alex  ' }).ownerName).toBe('Alex')
    expect(ap.set({ ownerName: '   ' }).ownerName).toBe('Alex')
    expect(ap.set({ ownerName: 'x'.repeat(61) }).ownerName).toBe('Alex')
    expect(ap.set({ ownerName: 7 as never }).ownerName).toBe('Alex')
    expect(ap.set({ ownerName: 'y'.repeat(60) }).ownerName).toBe('y'.repeat(60))
  })

  it('set: documentRoots need absolute paths and labels, at most 20, duplicates by path dropped', () => {
    const ap = createAppPrefs(new Prefs(new StateFile(file()), env), noLogin)
    const start = ap.get().documentRoots
    expect(ap.set({ documentRoots: [{ label: 'Rel', path: 'docs' }] }).documentRoots).toEqual(start)
    expect(ap.set({ documentRoots: [{ label: '  ', path: '/a' }] }).documentRoots).toEqual(start)
    expect(ap.set({ documentRoots: 'x' as never }).documentRoots).toEqual(start)
    const many = Array.from({ length: 21 }, (_, i) => ({ label: `L${i}`, path: `/r/${i}` }))
    expect(ap.set({ documentRoots: many }).documentRoots).toEqual(start)
    expect(ap.set({ documentRoots: many.slice(0, 20) }).documentRoots).toHaveLength(20)
    expect(
      ap.set({ documentRoots: [{ label: ' A ', path: '/a' }, { label: 'B', path: '/b' }, { label: 'A2', path: '/a' }] }).documentRoots
    ).toEqual([{ label: 'A', path: '/a' }, { label: 'B', path: '/b' }])
  })

  it('set: documentRoots inside ~/.hermes are rejected', () => {
    const ap = createAppPrefs(new Prefs(new StateFile(file()), env), noLogin)
    const start = ap.get().documentRoots
    for (const p of ['/Users/u/.hermes', '/Users/u/.hermes/profiles/nim'])
      expect(ap.set({ documentRoots: [{ label: 'H', path: p }] }).documentRoots).toEqual(start)
    expect(ap.set({ documentRoots: [{ label: 'H', path: '/Users/u/.hermes-notes' }] }).documentRoots).toEqual([{ label: 'H', path: '/Users/u/.hermes-notes' }])
  })

  it('currentOwnerName and currentLanguage read the prefs in use', () => {
    const p = new Prefs(new StateFile(file()), { ...env, osLocale: () => 'en-GB', fullName: () => 'John Smith' })
    setCurrentPrefs(p)
    expect(currentOwnerName()).toBe('John')
    expect(currentLanguage()).toBe('en')
    p.set({ language: 'hu', ownerName: 'Johnny' })
    expect(currentOwnerName()).toBe('Johnny')
    expect(currentLanguage()).toBe('hu')
  })
})

describe('engine mode (prefsVersion 2)', () => {
  const env = { home: '/Users/u', osLocale: () => 'hu-HU', fullName: () => 'Kovács Anna' }
  const APP_ROOTS = [{ label: APP_NAMES.documentsFolder, path: `/Users/u/Documents/${APP_NAMES.documentsFolder}` }]
  const onDisk = (f: string) => JSON.parse(fs.readFileSync(f, 'utf8'))

  it('legacy, v1 and external prefs have no engine: the wizard sets the built-in one up', () => {
    const v1Roots = [{ label: 'Work', path: '/Volumes/work' }]
    const cases: { raw: string; roots: unknown }[] = [
      { raw: JSON.stringify({ notificationsEnabled: false }), roots: APP_ROOTS },
      { raw: JSON.stringify({ prefsVersion: 1, notificationsEnabled: false, documentRoots: v1Roots }), roots: v1Roots },
      { raw: '{"notificationsEnabled": fal', roots: APP_ROOTS },
      { raw: JSON.stringify({ prefsVersion: 2, engine: { mode: 'external' }, onboarding: { status: 'done' }, documentRoots: v1Roots }), roots: v1Roots }
    ]
    for (const c of cases) {
      const f = file()
      fs.writeFileSync(f, c.raw)
      const d = new Prefs(new StateFile(f), env).get()
      expect(d.engine).toEqual({ mode: null, memory: 'nisso' })
      expect(d.onboarding.status).toBe('pending')
      expect(d.documentRoots).toEqual(c.roots)
    }
  })

  it('the old label of the documents folder is renamed, the folder stays', () => {
    const f = file()
    fs.writeFileSync(f, JSON.stringify({ prefsVersion: 2, engine: { mode: 'builtin' }, documentRoots: [{ label: OLD_DOCS_PLACE_LABEL, path: '/Users/u/Documents/Nisso' }] }))
    expect(new Prefs(new StateFile(f), env).get().documentRoots).toEqual([{ label: 'Dokumentumok', path: '/Users/u/Documents/Nisso' }])
  })

  it('fresh install has engine mode null', () => {
    const f = file()
    expect(new Prefs(new StateFile(f), env).get().engine).toEqual({ mode: null, memory: 'nisso' })
    expect(onDisk(f)).toMatchObject({ prefsVersion: 2, engine: { mode: null } })
  })

  it('v2 keeps a valid mode and nulls garbage', () => {
    const a = file()
    fs.writeFileSync(a, JSON.stringify({ prefsVersion: 2, engine: { mode: 'builtin' } }))
    expect(new Prefs(new StateFile(a), env).get().engine.mode).toBe('builtin')
    const b = file()
    fs.writeFileSync(b, JSON.stringify({ prefsVersion: 2, engine: { mode: 'cloud' } }))
    expect(new Prefs(new StateFile(b), env).get().engine.mode).toBeNull()
    const c = file()
    fs.writeFileSync(c, JSON.stringify({ prefsVersion: 2, engine: 'external' }))
    expect(new Prefs(new StateFile(c), env).get().engine.mode).toBeNull()
  })

  it('setEngineMode and setEngineMemory persist', () => {
    const f = file()
    const p = new Prefs(new StateFile(f), env)
    p.setEngineMode('builtin')
    p.setEngineMemory('none')
    expect(new Prefs(new StateFile(f), env).get().engine).toEqual({ mode: 'builtin', memory: 'none' })
  })

  it('fresh prefs default to nisso', () => {
    const f = file()
    expect(new Prefs(new StateFile(f), { ...env, memoryPackActive: () => true }).get().engine.memory).toBe('nisso')
    expect(onDisk(f).engine.memory).toBe('nisso')
  })

  const stored = (memory: unknown, active: boolean) => {
    const f = file()
    fs.writeFileSync(f, JSON.stringify({ prefsVersion: 2, engine: { mode: 'builtin', memory } }))
    const asked = vi.fn(() => active)
    const got = new Prefs(new StateFile(f), { ...env, memoryPackActive: asked }).get().engine.memory
    return { got, asked: asked.mock.calls.length, disk: onDisk(f).engine.memory }
  }

  it('true with active memory pack → hindsight', () => {
    expect(stored(true, true)).toEqual({ got: 'hindsight', asked: 1, disk: 'hindsight' })
    // An absent key in an existing file was the old default (true).
    expect(stored(undefined, true).got).toBe('hindsight')
  })

  it('true without → nisso', () => {
    expect(stored(true, false)).toEqual({ got: 'nisso', asked: 1, disk: 'nisso' })
    expect(stored(undefined, false).got).toBe('nisso')
  })

  it('false → none', () => {
    expect(stored(false, true)).toEqual({ got: 'none', asked: 0, disk: 'none' })
  })

  it('invalid string → nisso', () => {
    expect(stored('no', true)).toEqual({ got: 'nisso', asked: 0, disk: 'nisso' })
    expect(stored(3, true).got).toBe('nisso')
    // A valid backend is kept as is, without asking.
    for (const b of ['nisso', 'hindsight', 'none']) expect(stored(b, false)).toEqual({ got: b, asked: 0, disk: b })
  })

  it('a failing pack check migrates to nisso', () => {
    const f = file()
    fs.writeFileSync(f, JSON.stringify({ prefsVersion: 2, engine: { mode: 'builtin', memory: true } }))
    const p = new Prefs(new StateFile(f), { ...env, memoryPackActive: () => { throw new Error('unreadable state') } })
    expect(p.get().engine.memory).toBe('nisso')
  })

  it('setEngineMemory refuses an unknown backend', () => {
    const f = file()
    const p = new Prefs(new StateFile(f), env)
    p.setEngineMemory('hindsight')
    p.setEngineMemory('pro' as never)
    expect(new Prefs(new StateFile(f), env).get().engine.memory).toBe('hindsight')
  })

  it('get() returns a copy of engine', () => {
    const p = new Prefs(new StateFile(file()), env)
    ;(p.get().engine as { mode: unknown }).mode = 'builtin'
    expect(p.get().engine.mode).toBeNull()
  })

  it('a second start does not rewrite the file', () => {
    const f = file()
    fs.writeFileSync(f, JSON.stringify({ prefsVersion: 1, hiddenBots: ['sage'] }))
    new Prefs(new StateFile(f), env)
    const old = new Date(Date.now() - 60_000)
    fs.utimesSync(f, old, old)
    const before = fs.statSync(f).mtimeMs
    new Prefs(new StateFile(f), env)
    new Prefs(new StateFile(f), env)
    expect(fs.statSync(f).mtimeMs).toBe(before)
  })

  it('app prefs expose engineMode', () => {
    const f = file()
    fs.writeFileSync(f, JSON.stringify({ prefsVersion: 2, engine: { mode: 'builtin' } }))
    const ap = createAppPrefs(new Prefs(new StateFile(f), env), { available: false, get: () => false, set: () => {} })
    expect(ap.get().engineMode).toBe('builtin')
  })
})

describe('onboarding status (28)', () => {
  const env = { home: '/Users/u', osLocale: () => 'hu-HU', fullName: () => 'Kovács Anna' }
  const APP_ROOTS = [{ label: APP_NAMES.documentsFolder, path: `/Users/u/Documents/${APP_NAMES.documentsFolder}` }]
  const onDisk = (f: string) => JSON.parse(fs.readFileSync(f, 'utf8'))
  const withoutOnboarding = (d: Record<string, unknown>) => {
    const { onboarding: _o, ...rest } = d
    return rest
  }

  it('a file without the built-in engine keeps its settings and gets the wizard', () => {
    const base = { notificationsEnabled: false, loginItemConfigured: true, mobileEnabled: true, mobilePublic: false, briefTime: '07:30', hiddenBots: ['sage'] }
    const mine = [{ label: 'Work', path: '/Volumes/work' }]
    // The expected values are what 27 produced for the same input (no onboarding field yet).
    const cases: { raw: Record<string, unknown>; expected: Record<string, unknown> }[] = [
      {
        raw: base,
        expected: { ...base, primaryBot: 'default', language: 'auto', theme: 'system', edgeTab: true, edgeGlass: 80, autoDownloadUpdates: true, ownerName: 'Anna', documentRoots: APP_ROOTS, prefsVersion: 2, pausedBots: {}, engine: { mode: null, memory: 'nisso' }, toolAliasSlug: 'anna' }
      },
      {
        raw: { ...base, prefsVersion: 1, documentRoots: mine },
        expected: { ...base, primaryBot: 'default', language: 'auto', theme: 'system', edgeTab: true, edgeGlass: 80, autoDownloadUpdates: true, ownerName: 'Anna', documentRoots: mine, prefsVersion: 2, pausedBots: {}, engine: { mode: null, memory: 'nisso' }, toolAliasSlug: 'anna' }
      },
      {
        raw: { ...base, prefsVersion: 2, engine: { mode: 'external', memory: true }, ownerName: 'Penny', documentRoots: mine, language: 'en' },
        expected: { ...base, primaryBot: 'default', language: 'en', theme: 'system', edgeTab: true, edgeGlass: 80, autoDownloadUpdates: true, ownerName: 'Penny', documentRoots: mine, prefsVersion: 2, pausedBots: {}, engine: { mode: null, memory: 'nisso' }, toolAliasSlug: 'penny' }
      }
    ]
    for (const c of cases) {
      const f = file()
      fs.writeFileSync(f, JSON.stringify(c.raw))
      const d = new Prefs(new StateFile(f), env).get()
      expect(d.onboarding).toEqual({ status: 'pending' })
      expect(withoutOnboarding(d as unknown as Record<string, unknown>)).toEqual(c.expected)
      expect(onDisk(f).onboarding).toEqual({ status: 'pending' })
      // A second start keeps it pending.
      expect(new Prefs(new StateFile(f), env).get().onboarding.status).toBe('pending')
    }
  })

  it('fresh install is pending', () => {
    const f = file()
    expect(new Prefs(new StateFile(f), env).get().onboarding).toEqual({ status: 'pending' })
    expect(onDisk(f).onboarding).toEqual({ status: 'pending' })
  })

  it('v2 file with engine.mode null and no onboarding is pending', () => {
    const f = file()
    fs.writeFileSync(f, JSON.stringify({ prefsVersion: 2, engine: { mode: null, memory: true } }))
    expect(new Prefs(new StateFile(f), env).get().onboarding.status).toBe('pending')
  })

  it('stored status is kept; garbage is re-derived', () => {
    const a = file()
    fs.writeFileSync(a, JSON.stringify({ prefsVersion: 2, engine: { mode: 'builtin' }, onboarding: { status: 'in-progress' } }))
    expect(new Prefs(new StateFile(a), env).get().onboarding.status).toBe('in-progress')
    const b = file()
    fs.writeFileSync(b, JSON.stringify({ prefsVersion: 2, engine: { mode: 'builtin' }, onboarding: { status: 'done' } }))
    expect(new Prefs(new StateFile(b), env).get().onboarding.status).toBe('done')
    const c = file()
    fs.writeFileSync(c, JSON.stringify({ prefsVersion: 2, engine: { mode: 'builtin' }, onboarding: { status: 'finished' } }))
    expect(new Prefs(new StateFile(c), env).get().onboarding.status).toBe('done')
    const d = file()
    fs.writeFileSync(d, JSON.stringify({ prefsVersion: 2, engine: { mode: null }, onboarding: 'done' }))
    expect(new Prefs(new StateFile(d), env).get().onboarding.status).toBe('pending')
  })

  it('setOnboardingStatus persists and app prefs expose it', () => {
    const f = file()
    const p = new Prefs(new StateFile(f), env)
    p.setOnboardingStatus('in-progress')
    expect(new Prefs(new StateFile(f), env).get().onboarding.status).toBe('in-progress')
    p.setOnboardingStatus('bogus' as never)
    expect(new Prefs(new StateFile(f), env).get().onboarding.status).toBe('in-progress')
    p.setEngineMode('builtin')
    p.setOnboardingStatus('done')
    const ap = createAppPrefs(new Prefs(new StateFile(f), env), { available: false, get: () => false, set: () => {} })
    expect(ap.get().onboardingStatus).toBe('done')
  })

  it('get() returns a copy of onboarding', () => {
    const p = new Prefs(new StateFile(file()), env)
    ;(p.get().onboarding as { status: unknown }).status = 'done'
    expect(p.get().onboarding.status).toBe('pending')
  })
})

describe('prefs backup before a prefsVersion migration (29)', () => {
  const env = (backupDir?: string) => ({ home: '/Users/u', osLocale: () => 'hu-HU', fullName: () => 'Test Alec', backupDir })

  it('backs up an older prefs file once', () => {
    const f = file()
    const backups = path.join(path.dirname(f), 'backups')
    const v1 = JSON.stringify({ prefsVersion: 1, ownerName: 'Anna', loginItemConfigured: true })
    fs.writeFileSync(f, v1)
    new Prefs(new StateFile(f), env(backups))
    const b = path.join(backups, 'prefs-v1.json')
    expect(fs.readFileSync(b, 'utf8')).toBe(v1)
    const mtime = fs.statSync(b).mtimeMs
    new Prefs(new StateFile(f), env(backups))
    // Even another v1 file never overwrites the first backup.
    fs.writeFileSync(f, JSON.stringify({ prefsVersion: 1, ownerName: 'Other' }))
    new Prefs(new StateFile(f), env(backups))
    expect(fs.readFileSync(b, 'utf8')).toBe(v1)
    expect(fs.statSync(b).mtimeMs).toBe(mtime)
  })

  it('a legacy file without prefsVersion is backed up as v0', () => {
    const f = file()
    const backups = path.join(path.dirname(f), 'backups')
    fs.writeFileSync(f, '{"notificationsEnabled":false}')
    new Prefs(new StateFile(f), env(backups))
    expect(fs.readFileSync(path.join(backups, 'prefs-v0.json'), 'utf8')).toBe('{"notificationsEnabled":false}')
  })

  it('no backup for a current or missing file, or without backupDir', () => {
    const f = file()
    const backups = path.join(path.dirname(f), 'backups')
    new Prefs(new StateFile(f), env(backups))
    expect(fs.existsSync(backups)).toBe(false)
    new Prefs(new StateFile(f), env(backups))
    expect(fs.existsSync(backups)).toBe(false)
    const g = file()
    fs.writeFileSync(g, JSON.stringify({ prefsVersion: 1 }))
    new Prefs(new StateFile(g), env())
    expect(fs.readdirSync(path.dirname(g))).toEqual(['prefs.json'])
  })

  it('a failing backup still loads the prefs', () => {
    const v1 = JSON.stringify({ prefsVersion: 1, ownerName: 'Anna', briefTime: '07:30' })
    const f = file()
    const blocker = path.join(path.dirname(f), 'blocker')
    fs.writeFileSync(blocker, 'x')
    fs.writeFileSync(f, v1)
    const err = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const withBackup = new Prefs(new StateFile(f), env(path.join(blocker, 'backups'))).get()
    err.mockRestore()
    const g = file()
    fs.writeFileSync(g, v1)
    expect(withBackup).toEqual(new Prefs(new StateFile(g), env()).get())
  })

  it('StateFile exposes its path', () => {
    const f = file()
    expect(new StateFile(f).path).toBe(f)
  })
})

describe('theme', () => {
  it('defaults to system, stores a valid pick and reports only real changes', () => {
    const f = file()
    const onTheme = vi.fn()
    const p = new Prefs(new StateFile(f))
    const ap = createAppPrefs(p, { available: false, get: () => false, set: vi.fn() }, undefined, undefined, onTheme)
    expect(ap.get().theme).toBe('system')
    expect(ap.set({ theme: 'dark' }).theme).toBe('dark')
    ap.set({ theme: 'dark' })
    ap.set({ theme: 'pink' as never })
    expect(onTheme.mock.calls).toEqual([['dark']])
    expect(new Prefs(new StateFile(f)).get().theme).toBe('dark')
  })
})

describe('the edge tab', () => {
  const login = { available: false, get: () => false, set: vi.fn() }

  it('is on until switched off, and takes only a boolean', () => {
    const f = file()
    fs.writeFileSync(f, JSON.stringify({ prefsVersion: 2, notificationsEnabled: true }))
    const ap = createAppPrefs(new Prefs(new StateFile(f)), login)
    expect(ap.get().edgeTab).toBe(true)
    expect(ap.set({ edgeTab: 'x' as never }).edgeTab).toBe(true)
    expect(ap.set({ edgeTab: false }).edgeTab).toBe(false)
    expect(new Prefs(new StateFile(f)).get().edgeTab).toBe(false)
    expect(ap.get().edgeGlass).toBe(80) // glass unless the owner wants it solid
    expect(ap.set({ edgeGlass: 0 }).edgeGlass).toBe(0)
    expect(ap.set({ edgeGlass: 45.4 }).edgeGlass).toBe(45)
    expect(ap.set({ edgeGlass: 400 }).edgeGlass).toBe(100)
    expect(ap.set({ edgeGlass: Number.NaN }).edgeGlass).toBe(100)
    expect(new Prefs(new StateFile(f)).get().edgeGlass).toBe(100)
  })

  it('every saved change is told, with the settings as they are now', () => {
    const told = vi.fn()
    const ap = createAppPrefs(new Prefs(new StateFile(file())), login, undefined, undefined, undefined, told)
    ap.set({ hiddenBots: ['nim'] })
    expect(told).toHaveBeenCalledTimes(1)
    expect(told).toHaveBeenCalledWith(expect.objectContaining({ hiddenBots: ['nim'], edgeTab: true }))
  })
})

describe('kanban', () => {
  it('is on until the owner turns it off; only a real change is heard, and the other machine gets only a choice', () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'prefs-kanban-'))
    const f = path.join(d, 'prefs.json')
    const prefs = new Prefs(new StateFile(f))
    const a = createAppPrefs(prefs, { available: false, get: () => false, set: () => {} })
    const heard = vi.fn()
    const off = onKanbanChanged(heard)
    setCurrentPrefs(prefs)
    expect([a.get().kanban, currentKanban(), kanbanSwitch(prefs).get()]).toEqual([true, true, null])
    a.set({ kanban: true })
    expect(heard).not.toHaveBeenCalled()
    expect(kanbanSwitch(prefs).get()).toBe(true)
    a.set({ kanban: 'no' as never })
    expect(a.set({ kanban: false }).kanban).toBe(false)
    expect(heard).toHaveBeenCalledTimes(1)
    expect([currentKanban(), new Prefs(new StateFile(f)).get().kanban]).toEqual([false, false])
    off()
    fs.rmSync(d, { recursive: true, force: true })
  })
})
