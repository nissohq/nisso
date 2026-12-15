// @vitest-environment node
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it, expect, vi, beforeEach } from 'vitest'

/** Every call in this file comes from the app's own page (the sender check: ipc-guard.test.ts). */
const OWN_EVENT = vi.hoisted(() => ({ senderFrame: { url: 'file:///app/index.html', parent: null } }))
const handlers = new Map<string, (...a: unknown[]) => unknown>()
const sent: [string, ...unknown[]][] = []
vi.mock('./prefs', async (orig) => ({ ...(await orig<typeof import('./prefs')>()), currentOwnerName: () => 'Anna' }))
vi.mock('electron', () => ({
  ipcMain: {
    handle: (ch: string, fn: (...a: unknown[]) => unknown) => {
      if (handlers.has(ch)) throw new Error('Attempted to register a second handler for ' + ch)
      handlers.set(ch, (_e, ...a) => fn(OWN_EVENT, ...a))
    },
    removeHandler: (ch: string) => handlers.delete(ch)
  },
  BrowserWindow: { getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: (...a: [string, ...unknown[]]) => sent.push(a) } }] },
  shell: { openExternal: vi.fn(), showItemInFolder: vi.fn(), openPath: vi.fn(async () => '') },
  app: { getPath: () => '/tmp/nisso-test-userdata' }
}))

import { buildHandlers, registerIpc, registerFallbackIpc, type Handlers } from './ipc'
import { ProjectsService, type ProjectsDeps } from './projects/service'
import { ProjectStore } from './projects/store'
import { StateFile } from './state-file'
import { APP_NAMES } from '../shared/coexist'
import { IPC } from '../shared/ipc'
import { setIpcRenderer } from './ipc-guard'
import { setShareLookup } from './share-lock'
import { setBotWatcher } from '../core/sync/guard'

setIpcRenderer(OWN_EVENT.senderFrame.url)

beforeEach(() => {
  handlers.clear()
  sent.length = 0
})

describe('ipc', () => {
  it('forwards arguments to handlers (after the event)', async () => {
    const extra: Handlers = { 'nisso:test': (a, b) => [a, b] }
    const s = { connection: { on: vi.fn(), getState: vi.fn() }, inbox: { on: vi.fn(), items: () => [] } } as never
    registerIpc(s, extra)
    expect(await handlers.get('nisso:test')!({}, 'k', 2)).toEqual(['k', 2])
  })

  it('getConn awaits the first health check', async () => {
    const getState = vi.fn(async () => ({ server: 'up', auth: 'signed-in' }))
    registerIpc({ connection: { on: vi.fn(), getState }, inbox: { on: vi.fn(), items: () => [] }, http: {} } as never)
    expect(await handlers.get(IPC.getConn)!({})).toEqual({ server: 'up', auth: 'signed-in' })
    expect(getState).toHaveBeenCalled()
  })

  it('approve/markRead reject unknown keys; inbox returns items', async () => {
    const items = [{ key: 'k1', kind: 'done', title: 't', who: 'w', at: 1 }]
    registerIpc({ connection: { on: vi.fn(), getState: vi.fn() }, inbox: { on: vi.fn(), items: () => items }, http: {} } as never)
    expect(await handlers.get(IPC.inbox)!({})).toEqual(items)
    await expect(handlers.get(IPC.approve)!({}, 'nope')).rejects.toThrow('⟦inbox.unknownItem⟧{}')
    await expect(handlers.get(IPC.markRead)!({}, 'nope')).rejects.toThrow('⟦inbox.unknownItem⟧{}')
  })

  it('inbox actions resolve the key to an item and call the matching action', async () => {
    const item = { key: 'k1', kind: 'blocked', title: 't', who: 'w', at: 1, board: 'main', taskId: 't1' }
    const inboxActions = {
      closeWithoutAnswer: vi.fn(async () => {}), snooze: vi.fn(async () => {}), answerBlocked: vi.fn(async () => {}),
      restartStuck: vi.fn(async () => {}), releaseStuck: vi.fn(async () => {})
    }
    registerIpc({ connection: { on: vi.fn(), getState: vi.fn() }, inbox: { on: vi.fn(), items: () => [item] }, http: {}, inboxActions } as never)
    await handlers.get(IPC.inboxCloseNoAnswer)!({}, 'k1')
    expect(inboxActions.closeWithoutAnswer).toHaveBeenCalledWith(item, 'no-answer')
    await handlers.get(IPC.inboxSnooze)!({}, 'k1', 'activity')
    expect(inboxActions.snooze).toHaveBeenCalledWith(item, 'activity')
    await expect(handlers.get(IPC.inboxSnooze)!({}, 'k1', 'x')).rejects.toThrow('⟦inbox.invalidTime⟧{}')
    await handlers.get(IPC.inboxAnswerBlocked)!({}, 'k1', 'yes')
    expect(inboxActions.answerBlocked).toHaveBeenCalledWith(item, 'yes')
    await handlers.get(IPC.inboxRestartStuck)!({}, 'k1')
    await handlers.get(IPC.inboxReleaseStuck)!({}, 'k1')
    expect(inboxActions.restartStuck).toHaveBeenCalledWith(item)
    expect(inboxActions.releaseStuck).toHaveBeenCalledWith(item)
    await expect(handlers.get(IPC.inboxCloseNoAnswer)!({}, 'nope')).rejects.toThrow('⟦inbox.unknownItem⟧{}')
  })

  it('inboxAnswerAsk calls asks.answer with key and text', async () => {
    const item = { key: 'ask:nim:t1', kind: 'ask', title: 't', who: 'w', at: 1, ask: { askId: 'a1', question: 'Q?', expectsAnswer: true, profile: 'nim' } }
    const asks = { answer: vi.fn(async () => {}) }
    registerIpc({ connection: { on: vi.fn(), getState: vi.fn() }, inbox: { on: vi.fn(), items: () => [item] }, http: {}, asks } as never)
    await handlers.get(IPC.inboxAnswerAsk)!({}, 'ask:nim:t1', 'Yes')
    expect(asks.answer).toHaveBeenCalledWith('ask:nim:t1', 'Yes')
    await expect(handlers.get(IPC.inboxAnswerAsk)!({}, 'nope', 'x')).rejects.toThrow('⟦inbox.itemGone⟧{}')
  })

  it('inboxAnswerAsk refuses a non-ask item', async () => {
    const item = { key: 'k1', kind: 'blocked', title: 't', who: 'w', at: 1 }
    const asks = { answer: vi.fn(async () => {}) }
    registerIpc({ connection: { on: vi.fn(), getState: vi.fn() }, inbox: { on: vi.fn(), items: () => [item] }, http: {}, asks } as never)
    await expect(handlers.get(IPC.inboxAnswerAsk)!({}, 'k1', 'x')).rejects.toThrow('⟦inbox.notQuestion⟧{}')
    expect(asks.answer).not.toHaveBeenCalled()
  })

  it('inboxDiscussion opens the item found by key; unknown keys and fallback reject', async () => {
    const items = [{ key: 'kanban:main:t1', kind: 'blocked', title: 't', who: 'nim', board: 'main', taskId: 't1', at: 1 }]
    const discussions = { open: vi.fn(async () => ({ storedId: 's1', profile: 'nim' })) }
    registerIpc({ connection: { on: vi.fn(), getState: vi.fn() }, inbox: { on: vi.fn(), items: () => items }, http: {}, discussions } as never)
    expect(await handlers.get(IPC.inboxDiscussion)!({}, 'kanban:main:t1')).toEqual({ storedId: 's1', profile: 'nim' })
    expect(discussions.open).toHaveBeenCalledWith(items[0])
    await expect(handlers.get(IPC.inboxDiscussion)!({}, 'nope')).rejects.toThrow('⟦inbox.unknownItem⟧{}')
    registerFallbackIpc(new Error('boom'))
    await expect(handlers.get(IPC.inboxDiscussion)!({}, 'kanban:main:t1')).rejects.toThrow('boom')
  })

  it('fallback reports down and rejects actions with the startup error', async () => {
    registerFallbackIpc(new Error('boom'))
    expect(await handlers.get(IPC.getConn)!({})).toEqual({ server: 'down', auth: 'signed-out' })
    await expect(handlers.get(IPC.restartServer)!({})).rejects.toThrow('boom')
    await expect(handlers.get(IPC.login)!({})).rejects.toThrow('boom')
  })

  it('fallback mode rejects mobileStatus', async () => {
    registerFallbackIpc(new Error('boom'))
    for (const ch of [IPC.mobileStatus, IPC.mobileSetEnabled, IPC.mobilePairStart, IPC.mobileDevices, IPC.mobileRevoke])
      await expect(handlers.get(ch)!({}, true)).rejects.toThrow('boom')
  })

  it('openExternal allows only http/https/mailto', async () => {
    const { shell } = await import('electron')
    registerIpc({ connection: { on: vi.fn(), getState: vi.fn() }, inbox: { on: vi.fn(), items: () => [] }, http: {} } as never)
    await handlers.get(IPC.openExternal)!({}, 'https://example.com/a')
    expect(shell.openExternal).toHaveBeenCalledWith('https://example.com/a')
    for (const bad of ['javascript:alert(1)', 'file:///etc/passwd', 'nonsense'])
      await expect(handlers.get(IPC.openExternal)!({}, bad)).rejects.toThrow()
  })

  it('revealInFinder rejects an empty or whitespace path', async () => {
    const { shell } = await import('electron')
    registerIpc({ connection: { on: vi.fn(), getState: vi.fn() }, inbox: { on: vi.fn(), items: () => [] }, http: {} } as never)
    for (const bad of ['', '   ', undefined, null]) await expect(handlers.get(IPC.revealInFinder)!({}, bad)).rejects.toThrow('⟦common.notFound⟧{}')
    expect(shell.showItemInFolder).not.toHaveBeenCalled()
    await handlers.get(IPC.revealInFinder)!({}, '/Users/x/a.md')
    expect(shell.showItemInFolder).toHaveBeenCalledWith('/Users/x/a.md')
  })

  it('openExternalPath opens a document; another type is shown in Finder, and the message says so', async () => {
    const { shell } = await import('electron')
    vi.mocked(shell.showItemInFolder).mockClear()
    registerIpc({ connection: { on: vi.fn(), getState: vi.fn() }, inbox: { on: vi.fn(), items: () => [] }, http: {} } as never)
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'nisso-open-')))
    try {
      for (const n of ['a.pdf', 'a.zip']) writeFileSync(join(dir, n), 'x')
      await handlers.get(IPC.openExternalPath)!({}, join(dir, 'a.pdf'))
      expect(shell.openPath).toHaveBeenCalledExactlyOnceWith(join(dir, 'a.pdf'))
      expect(shell.showItemInFolder).not.toHaveBeenCalled()
      await expect(handlers.get(IPC.openExternalPath)!({}, join(dir, 'a.zip'))).rejects.toThrow('⟦files.revealed⟧{}')
      expect(shell.openPath).toHaveBeenCalledTimes(1)
      expect(shell.showItemInFolder).toHaveBeenCalledExactlyOnceWith(join(dir, 'a.zip'))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('fallback serves empty home lists and rejects new actions', async () => {
    registerFallbackIpc(new Error('boom'))
    for (const ch of [IPC.bots, IPC.recentSessions, IPC.boards]) expect(await handlers.get(ch)!({})).toEqual([])
    // null = "inbox unknown": the renderer must not prune restored item tabs against it.
    expect(await handlers.get(IPC.inbox)!({})).toBeNull()
    for (const ch of [IPC.board, IPC.taskDetail, IPC.attachmentDataUrl, IPC.openExternal, IPC.approve, IPC.markRead, IPC.pickFolder])
      await expect(handlers.get(ch)!({}, 'x')).rejects.toThrow('boom')
  })

  it('a project change reaches the window; after a failed start the feature looks absent and writes fail', async () => {
    const projects = new EventEmitter()
    registerIpc({ connection: { on: vi.fn(), getState: vi.fn() }, inbox: { on: vi.fn(), items: () => [] }, http: {}, projects } as never)
    projects.emit('changed')
    expect(sent).toEqual([[IPC.projectsChanged]])
    registerFallbackIpc(new Error('boom'))
    expect(await handlers.get(IPC.projects)!({})).toEqual({ enabled: false, projects: [], proposals: [], sessions: {}, foldersImported: false, projectContext: false })
    for (const ch of [IPC.projectItems, IPC.projectCreate, IPC.projectUpdate, IPC.projectRemove, IPC.projectLink, IPC.projectLeaveOut, IPC.projectDecide, IPC.projectsSetEnabled, IPC.projectsImportFolders, IPC.projectTaskCreate, IPC.projectFolder, IPC.projectTakeDoc]) await expect(handlers.get(ch)!({}, 'x')).rejects.toThrow('boom')
  })

  it('the folder of a project and a document for it: a bad id or path is refused, and so is everything while the projects are off', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'ipc-projects-'))
    try {
      const root = join(tmp, 'docs')
      mkdirSync(root)
      writeFileSync(join(root, 'plan.md'), 'x')
      const move = vi.fn(async () => undefined)
      const projects = new ProjectsService({ store: new ProjectStore(new StateFile(join(tmp, 'projects.json'))), docs: { root: () => root, home: tmp, move }, engineHome: () => null } as unknown as ProjectsDeps)
      const { id } = await projects.create({ name: 'Webshop' })
      registerIpc({ connection: { on: vi.fn(), getState: vi.fn() }, inbox: { on: vi.fn(), items: () => [] }, http: {}, projects } as never)
      const folder = async (...a: unknown[]) => handlers.get(IPC.projectFolder)!({}, ...a)
      const take = async (...a: unknown[]) => handlers.get(IPC.projectTakeDoc)!({}, ...a)
      for (const bad of [undefined, null, '', 5, {}]) {
        await expect(folder(bad), String(bad)).rejects.toThrow('ipc.missingName')
        await expect(take(bad, 'plan.md'), String(bad)).rejects.toThrow('ipc.missingName')
        await expect(take(id, bad), String(bad)).rejects.toThrow('ipc.missingName')
      }
      await expect(folder('p_none')).rejects.toThrow('projects.notFound')
      await expect(take('p_none', 'plan.md')).rejects.toThrow('projects.notFound')
      for (const bad of ['../x.md', '/etc/hosts', 'gone.md']) await expect(take(id, bad), bad).rejects.toThrow()
      await projects.setEnabled(false)
      await expect(folder(id)).rejects.toThrow('projects.off')
      await expect(take(id, 'plan.md')).rejects.toThrow('projects.off')
      expect(move).not.toHaveBeenCalled()
      expect(existsSync(join(root, 'webshop'))).toBe(false)
      await projects.setEnabled(true)
      expect(await folder(id)).toBe(join(root, 'webshop'))
      await take(id, 'plan.md')
      expect(move).toHaveBeenCalledTimes(1)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('fallback replaces already registered handlers without a duplicate error', async () => {
    registerIpc({ connection: { on: vi.fn(), getState: vi.fn() }, inbox: { on: vi.fn(), items: () => [] }, http: {} } as never)
    expect(() => registerFallbackIpc(new Error('boom'))).not.toThrow()
    expect(await handlers.get(IPC.getConn)!({})).toEqual({ server: 'down', auth: 'signed-out' })
  })

  it('boards/board go through the kanban endpoints', async () => {
    const get = vi.fn(async (p: string) => (p.endsWith('/boards') ? { boards: [{ slug: 'm', name: 'M', total: 1 }] } : { columns: [] }))
    registerIpc({ connection: { on: vi.fn(), getState: vi.fn() }, inbox: { on: vi.fn(), items: () => [] }, http: { get } } as never)
    expect(await handlers.get(IPC.boards)!({})).toEqual([{ slug: 'm', name: 'M', total: 1 }])
    expect(await handlers.get(IPC.board)!({}, 'm')).toEqual({ columns: [] })
    expect(get).toHaveBeenCalledWith('/api/plugins/kanban/board', { board: 'm' })
  })

  it('kanban writes validate names and go through PATCH/POST/GET', async () => {
    const send = vi.fn(async () => ({ task: { id: 't1', title: 'x', status: 'todo' } }))
    const get = vi.fn(async () => ({ assignees: [{ name: 'alfa' }] }))
    registerIpc({ connection: { on: vi.fn(), getState: vi.fn() }, inbox: { on: vi.fn(), items: () => [] }, http: { get, send } } as never)
    expect(await handlers.get(IPC.updateTask)!({}, 'm', 't1', { status: 'ready' })).toMatchObject({ id: 't1' })
    expect(send).toHaveBeenCalledWith('PATCH', '/api/plugins/kanban/tasks/t1', { status: 'ready' }, { board: 'm' })
    await handlers.get(IPC.commentTask)!({}, 'm', 't1', 'hello')
    expect(send).toHaveBeenCalledWith('POST', '/api/plugins/kanban/tasks/t1/comments', { body: 'hello\n\nRespond to Anna in English.', author: 'Anna' }, { board: 'm' })
    expect(await handlers.get(IPC.assignees)!({}, 'm')).toEqual(['alfa'])
    await expect(handlers.get(IPC.updateTask)!({}, '', 't1', { status: 'ready' })).rejects.toThrow()
    await expect(handlers.get(IPC.updateTask)!({}, 'm', 't1', { status: 'running' })).rejects.toThrow('⟦home.statusRunning⟧{}')
  })

  it('chat calls delegate to the chat service and push events reach the windows', async () => {
    const { EventEmitter } = await import('node:events')
    const chat = Object.assign(new EventEmitter(), {
      open: vi.fn(async () => ({ storedId: 's1' })),
      older: vi.fn(async () => ({ rows: [], hasOlder: false })),
      create: vi.fn(async () => ({ storedId: 'n1' })),
      submit: vi.fn(async () => ({ status: 'streaming' })),
      interrupt: vi.fn(async () => {}),
      respond: vi.fn(),
      close: vi.fn(),
      sessions: vi.fn(async () => [{ id: 'a' }]),
      status: vi.fn(() => 'live')
    })
    registerIpc({ connection: { on: vi.fn(), getState: vi.fn() }, inbox: { on: vi.fn(), items: () => [] }, http: {}, chat, projects: { on: vi.fn(), placeRows: async (rows: unknown) => rows } } as never)
    expect(await handlers.get(IPC.chatOpen)!({}, 's1', 'nim')).toEqual({ storedId: 's1' })
    expect(chat.open).toHaveBeenCalledWith('s1', 'nim')
    await handlers.get(IPC.chatOlder)!({}, 's1', 200)
    expect(chat.older).toHaveBeenCalledWith('s1', 200)
    await handlers.get(IPC.chatCreate)!({}, 'nim')
    expect(chat.create).toHaveBeenCalledWith('nim', undefined, undefined, undefined)
    await handlers.get(IPC.chatSubmit)!({}, 's1', 'Hello')
    expect(chat.submit).toHaveBeenCalledWith('s1', 'Hello')
    await handlers.get(IPC.chatSubmit)!({}, 's1', 'Look', ['/h/u/a.txt'])
    expect(chat.submit).toHaveBeenLastCalledWith('s1', 'Look', ['/h/u/a.txt'])
    await handlers.get(IPC.chatInterrupt)!({}, 's1')
    expect(chat.interrupt).toHaveBeenCalledWith('s1')
    await handlers.get(IPC.chatRespond)!({}, 'srq-1', { choice: 'once' })
    expect(chat.respond).toHaveBeenCalledWith('srq-1', { choice: 'once' })
    await handlers.get(IPC.chatClose)!({}, 's1')
    expect(chat.close).toHaveBeenCalledWith('s1')
    expect(await handlers.get(IPC.sessions)!({}, { profile: 'nim' })).toEqual([{ id: 'a' }])
    expect(chat.sessions).toHaveBeenCalledWith({ profile: 'nim' })
    expect(await handlers.get(IPC.chatStatus)!({})).toBe('live')

    chat.emit('event', { storedId: 's1', type: 'message.delta', payload: { text: 'x' } })
    chat.emit('request', 's1', { id: 'srq-1', method: 'approval', params: {} })
    chat.emit('status', 'reconnecting')
    expect(sent).toEqual([
      [IPC.chatEvent, { storedId: 's1', type: 'message.delta', payload: { text: 'x' } }],
      [IPC.chatRequest, 's1', { id: 'srq-1', method: 'approval', params: {} }],
      [IPC.chatStatusChanged, 'reconnecting']
    ])
  })

  it('fallback: sessions is empty, chat status off, chat calls reject', async () => {
    registerFallbackIpc(new Error('boom'))
    expect(await handlers.get(IPC.sessions)!({}, {})).toEqual([])
    expect(await handlers.get(IPC.chatStatus)!({})).toBe('off')
    for (const ch of [IPC.chatOpen, IPC.chatOlder, IPC.chatCreate, IPC.chatSubmit, IPC.chatInterrupt, IPC.chatRespond, IPC.chatClose, IPC.chatImage])
      await expect(handlers.get(ch)!({}, 'x')).rejects.toThrow('boom')
  })

  it('fallback: file list is empty with error, places empty, other file calls reject', async () => {
    registerFallbackIpc(new Error('boom'))
    expect(await handlers.get(IPC.fsList)!({}, '/x', false)).toEqual({ entries: [], error: '⟦common.unavailableDot⟧{}' })
    expect(await handlers.get(IPC.fsPlaces)!({})).toEqual([])
    for (const ch of [IPC.fsRead, IPC.revealInFinder, IPC.openExternalPath, IPC.copyText])
      await expect(handlers.get(ch)!({}, 'x')).rejects.toThrow('boom')
  })

  it('fallback replaces registered chat handlers', async () => {
    const { EventEmitter } = await import('node:events')
    registerIpc({ connection: { on: vi.fn(), getState: vi.fn() }, inbox: { on: vi.fn(), items: () => [] }, http: {}, chat: new EventEmitter() } as never)
    expect(() => registerFallbackIpc(new Error('boom'))).not.toThrow()
    expect(await handlers.get(IPC.sessions)!({}, {})).toEqual([])
  })
  it('admin calls go through EngineAdmin with the given profile', async () => {
    const get = vi.fn(async (path: string) => (path === '/api/skills' ? [{ name: 'k', enabled: true }] : { servers: [] }))
    const send = vi.fn(async () => ({ ok: true }))
    registerIpc({ connection: { on: vi.fn(), getState: vi.fn() }, inbox: { on: vi.fn(), items: () => [] }, http: { get, send } } as never)
    expect((await handlers.get(IPC.adminSkills)!({}, 'nim')) as unknown[]).toHaveLength(1)
    expect(get).toHaveBeenCalledWith('/api/skills', { profile: 'nim' })
    await handlers.get(IPC.adminSetMcpEnabled)!({}, 'gh', false, 'nim')
    expect(send).toHaveBeenCalledWith('PUT', '/api/mcp/servers/gh/enabled', { enabled: false }, { profile: 'nim' })
    await handlers.get(IPC.adminSetModel)!({}, 'p', 'm', true, 'nim')
    expect(send).toHaveBeenLastCalledWith('POST', '/api/model/set', { scope: 'main', provider: 'p', model: 'm', confirm_expensive_model: true }, { profile: 'nim' })
    for (const ch of [
      IPC.adminSkills, IPC.adminSkillContent, IPC.adminSetSkillEnabled, IPC.adminSaveSkillContent, IPC.adminMcpServers,
      IPC.adminSetMcpEnabled, IPC.adminMemoryEntries, IPC.adminMemoryEntry, IPC.adminSaveMemory, IPC.adminDeleteMemory,
      IPC.adminModelInfo, IPC.adminModelOptions, IPC.adminSetModel, IPC.adminProfiles, IPC.adminRecentArtifactsSource
    ])
      expect(handlers.has(ch)).toBe(true)
    // adminSaveSkillContent(name, content, base, profile)
    await (handlers.get(IPC.adminSaveSkillContent)!({}, 'k', '# new', '# old', 'nim') as Promise<unknown>).catch(() => {})
    expect(get).toHaveBeenLastCalledWith('/api/skills/content', { name: 'k', profile: 'nim' })
  })

  it('write channels require an explicit profile', async () => {
    const send = vi.fn(async () => ({ ok: true }))
    registerIpc({ connection: { on: vi.fn(), getState: vi.fn() }, inbox: { on: vi.fn(), items: () => [] }, http: { get: vi.fn(), send } } as never)
    const calls: [string, unknown[]][] = [
      [IPC.adminSetSkillEnabled, ['k', true]],
      [IPC.adminSaveSkillContent, ['k', 'c', 'b']],
      [IPC.adminSetMcpEnabled, ['gh', true]],
      [IPC.adminSaveMemory, ['memory:memory:0:abc123', 'x']],
      [IPC.adminDeleteMemory, ['memory:memory:0:abc123']],
      [IPC.adminSetModel, ['p', 'm', false]]
    ]
    for (const [ch, args] of calls) {
      await expect(handlers.get(ch)!({}, ...args, undefined)).rejects.toThrow('⟦ipc.missingProfile⟧{}')
      await expect(handlers.get(ch)!({}, ...args, '')).rejects.toThrow('⟦ipc.missingProfile⟧{}')
    }
    expect(send).not.toHaveBeenCalled()
  })

  it('skill and mcp write channels reject an empty name', async () => {
    const get = vi.fn(async () => ({ name: '', content: 'b', path: '' }))
    const send = vi.fn(async () => ({ ok: true }))
    registerIpc({ connection: { on: vi.fn(), getState: vi.fn() }, inbox: { on: vi.fn(), items: () => [] }, http: { get, send } } as never)
    for (const name of ['', '   ', undefined, null]) {
      await expect(handlers.get(IPC.adminSetSkillEnabled)!({}, name, true, 'nim')).rejects.toThrow('⟦ipc.missingName⟧{}')
      await expect(handlers.get(IPC.adminSaveSkillContent)!({}, name, 'c', 'b', 'nim')).rejects.toThrow('⟦ipc.missingName⟧{}')
      await expect(handlers.get(IPC.adminSetMcpEnabled)!({}, name, true, 'nim')).rejects.toThrow('⟦ipc.missingName⟧{}')
    }
    expect(send).not.toHaveBeenCalled()
    expect(get).not.toHaveBeenCalled()
  })

  it('signOut and app prefs delegate to auth and the prefs controller', async () => {
    const auth = { signOut: vi.fn() }
    const appPrefs = { get: vi.fn(() => ({ notificationsEnabled: true })), set: vi.fn((p: object) => ({ ...p })) }
    registerIpc({ connection: { on: vi.fn(), getState: vi.fn() }, inbox: { on: vi.fn(), items: () => [] }, http: {}, auth, appPrefs } as never)
    await handlers.get(IPC.signOut)!({})
    expect(auth.signOut).toHaveBeenCalled()
    expect(await handlers.get(IPC.getAppPrefs)!({})).toEqual({ notificationsEnabled: true })
    expect(await handlers.get(IPC.setAppPrefs)!({}, { notificationsEnabled: false })).toEqual({ notificationsEnabled: false })
    expect(appPrefs.set).toHaveBeenCalledWith({ notificationsEnabled: false })
  })

  it('presence returns the current info and is denied for the phone', async () => {
    const info = { at: 5, returned: true, since: null }
    registerIpc({ connection: { on: vi.fn(), getState: vi.fn() }, inbox: { on: vi.fn(), items: () => [] }, http: {}, presence: { current: () => info } } as never)
    expect(await handlers.get(IPC.presence)!({})).toEqual(info)
    const { REMOTE_POLICY } = await import('../shared/remote')
    expect(REMOTE_POLICY.presence).toBe('denied')
    expect(REMOTE_POLICY.presenceAck).toBe('denied')
  })

  it('presenceAck passes the return id to Presence (numbers only)', async () => {
    const ack = vi.fn()
    registerIpc({ connection: { on: vi.fn(), getState: vi.fn() }, inbox: { on: vi.fn(), items: () => [] }, http: {}, presence: { current: () => null, ack } } as never)
    await handlers.get(IPC.presenceAck)!({}, 'x')
    await handlers.get(IPC.presenceAck)!({}, 5)
    expect(ack).toHaveBeenCalledTimes(1)
    expect(ack).toHaveBeenCalledWith(5)
  })

  it('fallback: admin lists are null (unavailable, not empty), every other admin/settings call rejects', async () => {
    registerIpc({ connection: { on: vi.fn(), getState: vi.fn() }, inbox: { on: vi.fn(), items: () => [] }, http: {} } as never)
    expect(() => registerFallbackIpc(new Error('boom'))).not.toThrow()
    for (const ch of [IPC.adminSkills, IPC.adminMcpServers, IPC.adminMemoryEntries, IPC.adminProfiles, IPC.adminRecentArtifactsSource]) expect(await handlers.get(ch)!({})).toBeNull()
    for (const ch of [
      IPC.adminSkillContent, IPC.adminSetSkillEnabled, IPC.adminSaveSkillContent, IPC.adminSetMcpEnabled, IPC.adminMemoryEntry,
      IPC.adminSaveMemory, IPC.adminDeleteMemory, IPC.adminModelInfo, IPC.adminModelOptions, IPC.adminSetModel,
      IPC.signOut, IPC.getAppPrefs, IPC.setAppPrefs
    ])
      await expect(handlers.get(ch)!({}, 'x')).rejects.toThrow('boom')
  })
})

describe('bot lifecycle ipc (round 24)', () => {
  const base = () => {
    const http = { get: vi.fn(async (path: string) => (path === '/api/health' ? { version: 'mock-0.23.3' } : { profiles: [{ name: 'default' }, { name: 'sage' }] })), send: vi.fn(async () => ({ ok: true })) }
    const prefs = { get: () => ({ hiddenBots: [], pausedBots: {} }), set: vi.fn() }
    return { http, prefs, s: { connection: { on: vi.fn(), getState: vi.fn() }, inbox: { on: vi.fn(), items: () => [] }, http, prefs } as never }
  }

  it('every bot channel is registered', () => {
    const t = buildHandlers(base().s)
    for (const ch of [IPC.botLifecycle, IPC.botPause, IPC.botResume, IPC.botGatewayStart, IPC.botCreate, IPC.botDeletePreview, IPC.botDelete, IPC.botExport]) expect(typeof t[ch], ch).toBe('function')
  })

  it('dev without NISSO_BASE_URL: pause is refused and nothing is sent', async () => {
    const prev = process.env.NISSO_BASE_URL
    delete process.env.NISSO_BASE_URL
    try {
      const b = base()
      registerIpc(b.s)
      expect(await handlers.get(IPC.botPause)!({}, 'sage')).toEqual({ ok: false, reason: 'refused', message: 'In developer mode, only against the mock server.' })
      await expect(handlers.get(IPC.botDelete)!({}, 'sage', 'sage')).rejects.toThrow(/bots\.devMockOnly/)
      expect(b.http.send).not.toHaveBeenCalled()
    } finally {
      if (prev !== undefined) process.env.NISSO_BASE_URL = prev
    }
  })

  it('dev pointed at a server that is not the mock: refused', async () => {
    const prev = process.env.NISSO_BASE_URL
    process.env.NISSO_BASE_URL = 'http://127.0.0.1:9119'
    try {
      const b = base()
      b.http.get.mockImplementation(async () => ({ version: '0.23.3' }))
      registerIpc(b.s)
      await expect(handlers.get(IPC.botDelete)!({}, 'sage', 'sage')).rejects.toThrow(/bots\.devMockOnly/)
      expect(b.http.send).not.toHaveBeenCalled()
    } finally {
      if (prev === undefined) delete process.env.NISSO_BASE_URL
      else process.env.NISSO_BASE_URL = prev
    }
  })

  it('a wrong typed name never reaches the server', async () => {
    const b = base()
    registerIpc(b.s)
    await expect(handlers.get(IPC.botDelete)!({}, 'sage', 'Sage')).rejects.toThrow(/bots\.typedNameMismatch/)
    expect(b.http.send).not.toHaveBeenCalled()
  })

  it('the primary bot stays that under its new name', async () => {
    vi.stubEnv(`${APP_NAMES.envPrefix}BASE_URL`, 'http://127.0.0.1:1')
    setShareLookup(() => [])
    try {
      const b = base()
      b.http.send.mockImplementation((async () => ({ name: 'coder' })) as never)
      const prefs = { botRenamed: vi.fn() }
      const t = buildHandlers({ ...(b.s as object), prefs } as never)
      await t[IPC.adminRenameProfile](' sage ', 'coder')
      expect(prefs.botRenamed.mock.calls).toEqual([['sage', 'coder']])
    } finally {
      setShareLookup(null)
      vi.unstubAllEnvs()
    }
  })

  it('a rename and a delete ask the import first, and are told to it', async () => {
    vi.stubEnv(`${APP_NAMES.envPrefix}BASE_URL`, 'http://127.0.0.1:1')
    setShareLookup(() => [])
    try {
      const b = base()
      b.http.send.mockImplementation((async (method: string) => (method === 'PATCH' ? { name: 'coder' } : { ok: true })) as never)
      const changeBot = vi.fn((_bot: string, _fn: () => Promise<unknown>): Promise<unknown> => Promise.reject(new Error('in use')))
      const map = { remove: vi.fn(), rename: vi.fn() }
      const t = buildHandlers({ ...(b.s as object), prefs: { botRenamed: vi.fn(), get: () => ({ hiddenBots: [], pausedBots: {} }), set: vi.fn() }, importer: { run: { on: vi.fn(), changeBot }, map } } as never)
      await expect(t[IPC.adminRenameProfile](' sage ', 'coder')).rejects.toThrow('in use')
      await expect(t[IPC.botDelete](' sage ', 'sage')).rejects.toThrow('in use')
      expect(changeBot.mock.calls.map(([bot]) => bot)).toEqual(['sage', 'sage'])
      expect(b.http.send).not.toHaveBeenCalled()
      expect([map.rename, map.remove].flatMap((f) => f.mock.calls)).toEqual([])

      const watcher = { renamed: vi.fn(), deleted: vi.fn() }
      setBotWatcher(watcher)
      changeBot.mockImplementation((_bot, fn) => fn())
      expect(await t[IPC.adminRenameProfile]('sage', 'coder')).toEqual({ name: 'coder' })
      expect(map.rename).toHaveBeenCalledWith('sage', 'coder')
      await t[IPC.adminRenameProfile]('default', 'Bob')
      expect(map.rename).toHaveBeenCalledTimes(1) // only its shown name changed
      await t[IPC.botDelete]('sage', 'sage')
      expect(map.remove).toHaveBeenCalledWith('sage')
      expect([watcher.renamed.mock.calls, watcher.deleted.mock.calls]).toEqual([[['sage', 'coder']], [['sage']]])
    } finally {
      setBotWatcher(null)
      setShareLookup(null)
      vi.unstubAllEnvs()
    }
  })

  it('fallback rejects every bot channel', async () => {
    registerFallbackIpc(new Error('boom'))
    for (const ch of [IPC.botLifecycle, IPC.botPause, IPC.botResume, IPC.botGatewayStart, IPC.botCreate, IPC.botDeletePreview, IPC.botDelete, IPC.botExport]) {
      await expect(handlers.get(ch)!({}), ch).rejects.toThrow('boom')
    }
  })
})

describe('buildHandlers', () => {
  it('returns one handler per registered channel', () => {
    const s = { connection: { on: vi.fn(), getState: vi.fn() }, inbox: { on: vi.fn(), items: () => [] }, http: {} } as never
    const table = buildHandlers(s)
    expect(Object.keys(table)).toEqual(expect.arrayContaining([IPC.inbox, IPC.chatOpen, IPC.pickFolder]))
    const registered = registerIpc(s)
    expect(Object.keys(registered).sort()).toEqual(Object.keys(table).sort())
  })
})
