// @vitest-environment node
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { InboxItem } from '../../shared/inbox'
import { IPC } from '../../shared/ipc'
import { NOT_PAIRED } from '../../shared/sync'
import { CONFLICT_ITEM_EVERY_S, raiseSyncItem } from '../homebase/items'
import { conflictViews, cronItems, engineConfigSync, mcpPlaceViews, settleConflict } from './config-wiring'
import type { CronSync } from './cron-sync'
import { gatewayHandlers, type GatewayControl } from './control'
import { openDocStore, wireDoc, type ConflictRow, type DocStore } from './doc-store'
import { sha256 } from './docs'
import { setBotWatcher } from './guard'

const MAC = 'mac-1'
const VPS = 'vps-1'
const dirs: string[] = []
const stores: DocStore[] = []
afterEach(() => {
  for (const s of stores.splice(0)) s.close()
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})
const tmp = () => {
  const d = fs.mkdtempSync(join(os.tmpdir(), 'cw-'))
  dirs.push(d)
  return d
}
const kindOf = (id: string) => (id === MAC ? 'mac' : id === VPS ? 'vps' : null) as 'mac' | 'vps' | null

/** No import on this machine. */
const FREE = { between: <T>(pass: () => Promise<T>) => pass(), bots: null }

function fakeInbox() {
  const items: InboxItem[] = []
  return {
    items: () => items,
    upsertExternal: (i: InboxItem) => {
      const at = items.findIndex((x) => x.key === i.key)
      if (at >= 0) items[at] = i
      else items.push(i)
      return at < 0
    },
    resolve: (key: string) => void items.splice(items.findIndex((x) => x.key === key), 1)
  }
}

describe('config sync on a machine: engine commands and inbox items', () => {
  it('a bot made on the other machine is created through the engine CLI; a conflict is told once per bot per hour', async () => {
    const store = openDocStore(tmp())
    stores.push(store)
    const home = tmp()
    fs.mkdirSync(join(home, 'profiles'))
    const cli = vi.fn(async (args: string[]) => {
      if (args[1] === 'create') fs.mkdirSync(join(home, 'profiles', args[2]))
      return { code: 0 }
    })
    const inbox = fakeInbox()
    const sync = engineConfigSync({
      syncDir: tmp(),
      self: MAC,
      isVps: false,
      key: randomBytes(32),
      hub: { push: async (at, f, ops) => store.push(MAC, at, f, ops), changes: async (s) => store.changes(s), mcpPlaces: async () => store.mcpPlaces(), doc: async (p) => wireDoc(store.doc(p)), now: Date.now },
      engine: { home: () => home, cli },
      profiles: () => ['default', ...fs.readdirSync(join(home, 'profiles'))],
      inbox,
      kindOf,
      ...FREE,
      log: () => undefined
    })
    const b64 = (t: string) => Buffer.from(t).toString('base64')
    store.push(VPS, Date.now(), [{ path: 'bot/finder/SOUL.md', baseRev: 0, sha256: 'x', content: b64('k') }])
    expect(store.doc('bot/finder/SOUL.md')).toBeNull()
    store.push(VPS, Date.now(), [{ path: 'bot/finder/SOUL.md', baseRev: 0, sha256: sha256('k'), content: b64('k') }])
    await sync.pass()
    expect(cli).toHaveBeenCalledWith(['profile', 'create', 'finder', '--no-alias', '--no-credentials'])
    expect(fs.readFileSync(join(home, 'profiles', 'finder', 'SOUL.md'), 'utf8')).toBe('k')
    // the Mac saved offline earlier, the VPS later: the Mac's save loses, the owner is told
    fs.writeFileSync(join(home, 'profiles', 'finder', 'SOUL.md'), 'mac')
    store.push(VPS, Date.now() + 5000, [{ path: 'bot/finder/SOUL.md', baseRev: 1, sha256: sha256('vps'), content: b64('vps') }])
    await sync.pass()
    expect(inbox.items().map((i) => [i.key, i.titleKey, i.titleParams])).toEqual([['sync:configConflict:finder', 'homebase.configConflict.title', { bot: 'finder', machine: 'VPS' }]])
  })

  it('a token of a platform that is off here is not sent (no machine owns a messaging platform any more)', async () => {
    const store = openDocStore(tmp())
    stores.push(store)
    const home = tmp()
    fs.mkdirSync(join(home, 'profiles'))
    fs.writeFileSync(join(home, 'config.yaml'), 'platforms:\n  telegram:\n    enabled: false\n')
    fs.writeFileSync(join(home, '.env'), 'TELEGRAM_BOT_TOKEN=t1\n')
    const sync = engineConfigSync({
      ...{ syncDir: tmp(), self: MAC, isVps: false, key: randomBytes(32), profiles: () => ['default'], inbox: fakeInbox(), kindOf, ...FREE, log: () => undefined },
      hub: { push: async (at, f, ops) => store.push(MAC, at, f, ops), changes: async (s) => store.changes(s), mcpPlaces: async () => store.mcpPlaces(), doc: async (p) => wireDoc(store.doc(p)), now: Date.now },
      engine: { home: () => home, cli: async () => ({ code: 0 }) }
    })
    await sync.pass()
    expect(store.doc('bot/default/env')).toBeNull()
    await sync.pass()
    expect(store.doc('bot/default/env')).toBeNull()
  })

  it('writes nothing while an import goes on, and tells it which bots the other machine renamed or deleted', async () => {
    const store = openDocStore(tmp())
    stores.push(store)
    const home = tmp()
    const bot = (name: string) => join(home, 'profiles', name)
    for (const b of ['kuto', 'regi']) {
      fs.mkdirSync(bot(b), { recursive: true })
      fs.writeFileSync(join(bot(b), 'SOUL.md'), b)
    }
    let isImporting = false
    const told: string[] = []
    const watched: string[] = []
    setBotWatcher({ renamed: (from, to) => watched.push(`${from} > ${to}`), deleted: (b) => watched.push(`- ${b}`) })
    const cron = { virtualDocs: () => [], writeVirtual: async () => undefined, gate: vi.fn(async () => true), renamed: vi.fn(), retry: async () => undefined } as unknown as CronSync
    const sync = engineConfigSync({
      ...{ syncDir: tmp(), self: MAC, isVps: false, key: randomBytes(32), inbox: fakeInbox(), kindOf, cron, log: () => undefined },
      profiles: () => ['default', ...fs.readdirSync(join(home, 'profiles'))],
      hub: { push: async (at, f, ops) => store.push(MAC, at, f, ops), changes: async (s) => store.changes(s), mcpPlaces: async () => store.mcpPlaces(), doc: async (p) => wireDoc(store.doc(p)), now: Date.now },
      engine: { home: () => home, cli: async (args) => (args[1] === 'rename' && fs.renameSync(bot(args[2]), bot(args[3])), { code: 0 }) },
      between: async (pass) => (isImporting ? null : pass()),
      bots: { renamed: (from, to) => told.push(`${from} > ${to}`), deleted: (b) => told.push(`- ${b}`) }
    })
    await sync.pass()
    store.push(VPS, Date.now(), [], [{ kind: 'rename', profile: 'kuto', to: 'kutato' }, { kind: 'delbot', profile: 'regi' }])
    isImporting = true
    expect(await sync.pass()).toEqual({ pushed: 0, pulled: 0, queued: true })
    await sync.gate()
    expect(cron.gate).toHaveBeenCalledTimes(1) // which machine runs the jobs is not held up
    expect([fs.readdirSync(join(home, 'profiles')), told]).toEqual([['kuto', 'regi'], []])
    isImporting = false
    await sync.pass()
    expect([fs.readdirSync(join(home, 'profiles')), told]).toEqual([['kutato'], ['kuto > kutato', '- regi']])
    expect(watched).toEqual(told)
    setBotWatcher(null)
  })

  it('tells `bots.created` of a bot that came from the other machine, once it is made here', async () => {
    const store = openDocStore(tmp())
    stores.push(store)
    const home = tmp()
    fs.mkdirSync(join(home, 'profiles'))
    const told: string[] = []
    const sync = engineConfigSync({
      ...{ syncDir: tmp(), self: MAC, isVps: false, key: randomBytes(32), inbox: fakeInbox(), kindOf, log: () => undefined, between: FREE.between },
      profiles: () => ['default', ...fs.readdirSync(join(home, 'profiles'))],
      hub: { push: async (at, f, ops) => store.push(MAC, at, f, ops), changes: async (s) => store.changes(s), mcpPlaces: async () => store.mcpPlaces(), doc: async (p) => wireDoc(store.doc(p)), now: Date.now },
      engine: { home: () => home, cli: async (args) => (args[1] === 'create' && (told.push(`made ${args[2]}`), fs.mkdirSync(join(home, 'profiles', args[2]))), { code: 0 }) },
      bots: { created: (b) => told.push(`+ ${b}`), renamed: () => undefined, deleted: () => undefined }
    })
    const soul = 'Nova'
    store.push(VPS, Date.now(), [{ path: 'bot/nova/SOUL.md', baseRev: 0, sha256: sha256(soul), content: Buffer.from(soul).toString('base64') }])
    await sync.pass()
    expect(told).toEqual(['made nova', '+ nova'])
  })

  it('a move to this machine that it could not hold is told once, and stays until the owner dismisses it', () => {
    const inbox = fakeInbox()
    const items = cronItems(inbox, 'VPS')
    items.moveFailed?.('kuto', 'm1', 'Reggeli')
    items.moveFailed?.('kuto', 'm1', 'Reggeli')
    items.settled('kuto', 'm1')
    expect(inbox.items()).toMatchObject([{ key: 'sync:cronMoveFailed:kuto/m1', titleKey: 'homebase.cronMoveFailed.title', summaryParams: { bot: 'kuto', job: 'Reggeli', machine: 'VPS' } }])
    expect(inbox.items()[0].title).toContain('Reggeli')
    expect(inbox.items()[0].summary).not.toMatch(/hermes/i)
  })

  it('a job that this machine cannot hold is one item, which goes when it is settled; what was refused is tried before a pass, not in an import', async () => {
    const inbox = fakeInbox()
    const items = cronItems(inbox, 'VPS')
    items.refused('kuto', 'm1', 'Reggeli')
    items.refused('kuto', 'm2', 'Esti')
    items.settled('kuto', 'm2')
    items.settled('kuto', 'm3')
    expect(inbox.items()).toMatchObject([{ key: 'sync:cronRefused:kuto/m1', titleKey: 'homebase.cronRefused.title', summaryParams: { bot: 'kuto', job: 'Reggeli', machine: 'VPS' } }])
    expect(inbox.items()[0].title).toContain('Reggeli')

    const store = openDocStore(tmp())
    stores.push(store)
    const home = tmp()
    let isImporting = true
    const retry = vi.fn(async () => undefined)
    const cron = { virtualDocs: () => [], writeVirtual: async () => undefined, gate: async () => false, renamed: () => undefined, retry } as unknown as CronSync
    const sync = engineConfigSync({
      ...{ syncDir: tmp(), self: MAC, isVps: false, key: randomBytes(32), inbox, kindOf, cron, log: () => undefined, profiles: () => ['default'], bots: null },
      hub: { push: async (at, f, ops) => store.push(MAC, at, f, ops), changes: async (s) => store.changes(s), mcpPlaces: async () => store.mcpPlaces(), doc: async (p) => wireDoc(store.doc(p)), now: Date.now },
      engine: { home: () => home, cli: async () => ({ code: 0 }) },
      between: async (pass) => (isImporting ? null : pass())
    })
    await sync.pass()
    expect(retry).not.toHaveBeenCalled()
    isImporting = false
    await sync.pass()
    expect(retry).toHaveBeenCalledExactlyOnceWith(['default'])
  })

  it('a missed run is one inbox item per job after the gate, named by the home machine; a later missed time updates it, and it goes when it is no longer missed', async () => {
    const store = openDocStore(tmp())
    stores.push(store)
    const inbox = fakeInbox()
    let open = [{ profile: 'kuto', uid: 'm1', due: 1_000_000, name: 'Reggeli' }]
    const missed = vi.fn(async () => open)
    const cron = { virtualDocs: () => [], writeVirtual: async () => undefined, gate: async () => false, renamed: () => undefined, retry: async () => undefined, missed } as unknown as CronSync
    const sync = engineConfigSync({
      ...{ syncDir: tmp(), self: VPS, isVps: true, key: randomBytes(32), inbox, kindOf, cron, log: () => undefined, profiles: () => ['kuto'], ...FREE },
      hub: { push: async (at, f, ops) => store.push(VPS, at, f, ops), changes: async (s) => store.changes(s), mcpPlaces: async () => store.mcpPlaces(), doc: async (p) => wireDoc(store.doc(p)), now: Date.now },
      engine: { home: () => tmp(), cli: async () => ({ code: 0 }) },
      homeSeenAt: () => 42,
      watch: () => watch
    })
    let watch = { reached: false, onlineSince: null as number | null }
    await sync.gate()
    // Whether this pass reached the other machine, and since when this one is online, go to the cron sync.
    expect(missed).toHaveBeenLastCalledWith(['kuto'], 42, { reached: false, onlineSince: null })
    watch = { reached: false, onlineSince: 7 }
    await sync.gate()
    expect(missed).toHaveBeenLastCalledWith(['kuto'], 42, { reached: false, onlineSince: 7 })
    expect(inbox.items()).toMatchObject([
      { key: 'cron-missed:kuto/m1', kind: 'cronMissed', who: 'cron', titleKey: 'inbox.cronMissed.title', titleParams: { job: 'Reggeli' }, summaryParams: { bot: 'kuto', machine: 'Mac' }, cronMissed: { profile: 'kuto', uid: 'm1', due: 1_000_000, home: 'mac' } }
    ])
    expect(inbox.items()[0].title).toContain('Reggeli')
    expect(`${inbox.items()[0].title} ${inbox.items()[0].summary}`).not.toMatch(/hermes/i)
    const first = inbox.items()[0]
    await sync.gate()
    expect(inbox.items()).toEqual([first])
    open = [{ ...open[0], due: 2_000_000 }]
    await sync.gate()
    expect(inbox.items()).toMatchObject([{ key: 'cron-missed:kuto/m1', cronMissed: { due: 2_000_000 } }])
    open = []
    await sync.gate()
    expect(inbox.items()).toEqual([])
  })

  it('raiseSyncItem: a conflict item comes back only after an hour; other items once', () => {
    const inbox = fakeInbox()
    expect(raiseSyncItem(inbox, 'configConflict', 'finder', { bot: 'finder', machine: 'Mac' }, 1000)).toBe(true)
    expect(raiseSyncItem(inbox, 'configConflict', 'finder', { bot: 'finder', machine: 'Mac' }, 1000 + CONFLICT_ITEM_EVERY_S - 1)).toBe(false)
    raiseSyncItem(inbox, 'configConflict', 'finder', { bot: 'finder', machine: 'VPS' }, 1000 + CONFLICT_ITEM_EVERY_S)
    expect(inbox.items()[0].at).toBe(1000 + CONFLICT_ITEM_EVERY_S)
    expect(raiseSyncItem(inbox, 'botDeleted', 'author', { bot: 'author' }, 1)).toBe(true)
    expect(raiseSyncItem(inbox, 'botDeleted', 'author', { bot: 'author' }, 99_999)).toBe(false)
  })
})

describe('conflicts for the screens (§5.6)', () => {
  const row = (over: Partial<ConflictRow>): ConflictRow => ({ id: 1, profile: 'finder', path: 'bot/finder/SOUL.md', kept: VPS, lost: MAC, lostRev: 1, at: Date.now(), ...over })

  it('lists the last week, newest first, without settled ones; env keys cannot be restored one by one', async () => {
    const dir = tmp()
    const rows = [row({ id: 1, at: Date.now() - 8 * 86_400_000 }), row({ id: 2 }), row({ id: 3, path: 'bot/finder/env#OPENAI_API_KEY' })]
    expect(conflictViews(rows, dir, kindOf, () => null)).toEqual([
      expect.objectContaining({ id: 3, file: 'env › OPENAI_API_KEY', restorable: false }),
      expect.objectContaining({ id: 2, file: 'SOUL.md', kept: 'vps', lost: 'mac', restorable: true })
    ])
    const restore = vi.fn(async () => 4)
    await settleConflict({ syncDir: dir, rows, id: 2, restore: true, doRestore: restore })
    expect(restore).toHaveBeenCalledWith('bot/finder/SOUL.md', 1)
    await settleConflict({ syncDir: dir, rows, id: 3, restore: false, doRestore: restore })
    expect(conflictViews(rows, dir, kindOf, () => null)).toEqual([])
    await expect(settleConflict({ syncDir: dir, rows, id: 9, restore: false, doRestore: restore })).rejects.toThrow(/sync\.conflictGone/)
  })

  it('a project goes by its name, not by its file; the switches and a deleted project have none', () => {
    const rows = ['p_1', 'p_2', 'settings', 'questions'].map((id, i) => row({ id: i, profile: 'default', path: `bot/default/projects/${id}.json` }))
    const views = conflictViews(rows, tmp(), kindOf, (id) => (id === 'p_1' ? 'Webshop' : null))
    expect(views.map((v) => [v.file, v.about])).toEqual([['', 'questionsSwitch'], ['', 'projectsSwitch'], ['', 'project'], ['Webshop', 'project']])
  })

  it('the channels: lists, settles, places; nothing without a control', async () => {
    const none = gatewayHandlers(() => null)
    expect(await none[IPC.syncConflicts]()).toEqual([])
    expect(await none[IPC.syncMcpPlaces]('default')).toEqual([])
    await expect(none[IPC.syncSettleConflict](1, true)).rejects.toThrow(/sync\.notPaired/)
    const calls: unknown[][] = []
    const c: GatewayControl = {
      status: () => NOT_PAIRED,
      switchTo: async () => 'moved',
      conflicts: async () => [],
      settleConflict: async (...a) => void calls.push(['settle', ...a]),
      mcpPlaces: async () => [{ server: 'agenda', macOnly: true, suggested: false }],
      setMcpPlace: async (...a) => void calls.push(['place', ...a])
    }
    const h = gatewayHandlers(() => c)
    await h[IPC.syncSettleConflict](7, 'yes')
    await expect(h[IPC.syncSettleConflict]('7', true)).rejects.toThrow()
    await h[IPC.syncSetMcpPlace]('default', 'agenda', true)
    await expect(h[IPC.syncSetMcpPlace]('../x', 'agenda', true)).rejects.toThrow()
    expect(await h[IPC.syncMcpPlaces]('default')).toHaveLength(1)
    expect(calls).toEqual([
      ['settle', 7, false],
      ['place', 'default', 'agenda', true]
    ])
  })
})

describe('Mac-only MCP placements (§9)', () => {
  it('reads the bot config, leaves out Nisso\'s own entry, marks placed and suggested servers', () => {
    const home = tmp()
    fs.mkdirSync(join(home, 'profiles', 'finder'), { recursive: true })
    fs.writeFileSync(
      join(home, 'profiles', 'finder', 'config.yaml'),
      'mcp_servers:\n  hermes-app-goals:\n    url: http://127.0.0.1:1/x\n  agenda:\n    command: /Users/anna/bin/cal\n  web:\n    url: https://example.com/mcp\n  notes:\n    command: osascript\n'
    )
    const views = mcpPlaceViews({ home, profile: 'finder', places: [{ profile: 'finder', server: 'notes', place: MAC }], macId: MAC })
    expect(views).toEqual([
      { server: 'agenda', macOnly: false, suggested: true },
      { server: 'web', macOnly: false, suggested: false },
      { server: 'notes', macOnly: true, suggested: false }
    ])
  })
})
