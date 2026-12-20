// @vitest-environment node
import { questionId } from '../shared/inbox'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, promises, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it, expect, vi, beforeEach } from 'vitest'

/** Every call in this file comes from the app's own page (the sender check: ipc-guard.test.ts). */
const OWN_EVENT = vi.hoisted(() => ({ senderFrame: { url: 'file:///app/index.html', parent: null }, sender: undefined as unknown }))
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

import { buildHandlers, edgeChatHandlers, registerIpc, registerFallbackIpc, type Handlers } from './ipc'
import { holdStaged, markSent, setStagingDir, STAGING_DIR } from './chat/staging'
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
      restartStuck: vi.fn(async () => {}), releaseStuck: vi.fn(async () => {}), runHere: vi.fn(async () => {}), moveHere: vi.fn(async () => {})
    }
    registerIpc({ connection: { on: vi.fn(), getState: vi.fn() }, inbox: { on: vi.fn(), items: () => [item] }, http: {}, inboxActions } as never)
    await handlers.get(IPC.inboxCloseNoAnswer)!({}, 'k1')
    expect(inboxActions.closeWithoutAnswer).toHaveBeenCalledWith(item)
    await handlers.get(IPC.inboxSnooze)!({}, 'k1', 'activity')
    expect(inboxActions.snooze).toHaveBeenCalledWith(item, 'activity')
    await expect(handlers.get(IPC.inboxSnooze)!({}, 'k1', 'x')).rejects.toThrow('⟦inbox.invalidTime⟧{}')
    await handlers.get(IPC.inboxAnswerBlocked)!({}, 'k1', 'yes')
    expect(inboxActions.answerBlocked).toHaveBeenCalledWith(item, 'yes')
    await handlers.get(IPC.inboxRestartStuck)!({}, 'k1')
    await handlers.get(IPC.inboxReleaseStuck)!({}, 'k1')
    expect(inboxActions.restartStuck).toHaveBeenCalledWith(item)
    expect(inboxActions.releaseStuck).toHaveBeenCalledWith(item)
    await handlers.get(IPC.inboxRunHere)!({}, 'k1')
    await handlers.get(IPC.inboxMoveHere)!({}, 'k1')
    expect(inboxActions.runHere).toHaveBeenCalledWith(item)
    expect(inboxActions.moveHere).toHaveBeenCalledWith(item)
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

  it('an answer or a message about a question that another one took the place of is refused; without its name all is as before', async () => {
    const ask = { key: 'ask:nim:nim', kind: 'ask', title: 't', who: 'nim', at: 5, ask: { askId: 'a2', question: 'Q2?', expectsAnswer: true, profile: 'nim' } }
    const blocked = { key: 'kanban:main:t1', kind: 'blocked', title: 't', who: 'nim', board: 'main', taskId: 't1', at: 7 }
    const asks = { answer: vi.fn(async () => {}) }
    const talks = { say: vi.fn(async () => ({ storedId: 's1', profile: 'nim' })) }
    registerIpc({ connection: { on: vi.fn(), getState: vi.fn() }, inbox: { on: vi.fn(), items: () => [ask, blocked] }, http: {}, asks, talks } as never)
    const call = (ch: string, ...a: unknown[]) => handlers.get(ch)!({}, ...a)
    await expect(call(IPC.inboxAnswerAsk, ask.key, 'Yes', 'a1')).rejects.toThrow('⟦inbox.itemGone⟧{}')
    await expect(call(IPC.inboxSay, ask.key, 'Why?', undefined, 'a1')).rejects.toThrow('⟦inbox.itemGone⟧{}')
    await expect(call(IPC.inboxSay, blocked.key, 'Why?', undefined, questionId({ ...blocked, at: 6 } as never))).rejects.toThrow('⟦inbox.itemGone⟧{}')
    expect(asks.answer).not.toHaveBeenCalled()
    expect(talks.say).not.toHaveBeenCalled()
    for (const seen of [['a2'], [], [undefined], [null]]) await call(IPC.inboxAnswerAsk, ask.key, 'Yes', ...seen)
    expect(asks.answer).toHaveBeenCalledTimes(4)
    await call(IPC.inboxSay, ask.key, 'Why?', null, 'a2')
    await call(IPC.inboxSay, blocked.key, 'Why?', ['/a.png'], questionId(blocked as never))
    await call(IPC.inboxSay, blocked.key, 'Why?')
    expect(talks.say).toHaveBeenCalledTimes(3)
  })

  it('closing a question that another one took the place of is refused; without its name all is as before', async () => {
    const ask = { key: 'ask:nim:nim', kind: 'ask', title: 't', who: 'nim', at: 5, ask: { askId: 'a2', question: 'Q2?', expectsAnswer: true, profile: 'nim' } }
    const blocked = { key: 'kanban:main:t1', kind: 'blocked', title: 't', who: 'nim', board: 'main', taskId: 't1', at: 7 }
    // A key that is missing now, where the owner saw a question.
    const access = { ...blocked, key: 'kanban:main:t2', taskId: 't2', signal: { type: 'access', target: 'GA4' } }
    const chat = { key: 'chat:s:r', kind: 'chat-approval', title: 't', who: 'nim', at: 5, requestId: 'r' }
    const inboxActions = { closeWithoutAnswer: vi.fn(async () => true) }
    registerIpc({ connection: { on: vi.fn(), getState: vi.fn() }, inbox: { on: vi.fn(), items: () => [ask, blocked, access, chat] }, http: {}, inboxActions } as never)
    const close = (...a: unknown[]) => handlers.get(IPC.inboxCloseNoAnswer)!({}, ...a)
    for (const [key, seen] of [[ask.key, 'a1'], [blocked.key, 'at:6'], [access.key, 'at:6']]) await expect(close(key, seen)).rejects.toThrow('⟦inbox.itemGone⟧{}')
    expect(inboxActions.closeWithoutAnswer).not.toHaveBeenCalled()
    await close(ask.key, 'a2')
    await close(blocked.key, questionId(blocked as never))
    for (const i of [ask, blocked, access, chat]) for (const seen of [[], [undefined], [null]]) await close(i.key, ...seen)
    expect(inboxActions.closeWithoutAnswer).toHaveBeenCalledTimes(14)
  })

  it('a question that was answered elsewhere meanwhile is neither answered nor closed again; what is no question still closes', async () => {
    const closed = { at: 9, reason: 'answered' }
    const ask = { key: 'ask:nim:nim', kind: 'ask', title: 't', who: 'nim', at: 5, ask: { askId: 'a2', question: 'Q2?', expectsAnswer: true, profile: 'nim' }, closed }
    const blocked = { key: 'kanban:main:t1', kind: 'blocked', title: 't', who: 'nim', board: 'main', taskId: 't1', at: 7, closed }
    const inboxActions = { closeWithoutAnswer: vi.fn(async () => true) }
    const asks = { answer: vi.fn(async () => {}) }
    registerIpc({ connection: { on: vi.fn(), getState: vi.fn() }, inbox: { on: vi.fn(), items: () => [ask, blocked] }, http: {}, inboxActions, asks } as never)
    const call = (ch: string, ...a: unknown[]) => handlers.get(ch)!({}, ...a)
    for (const i of [ask, blocked]) await expect(call(IPC.inboxCloseNoAnswer, i.key, questionId(i as never))).rejects.toThrow('⟦inbox.itemGone⟧{}')
    await expect(call(IPC.inboxAnswerAsk, ask.key, 'Yes', 'a2')).rejects.toThrow('⟦inbox.itemGone⟧{}')
    expect(inboxActions.closeWithoutAnswer).not.toHaveBeenCalled()
    expect(asks.answer).not.toHaveBeenCalled()
    // The owner saw no question there, so nothing is named: as before.
    await call(IPC.inboxCloseNoAnswer, blocked.key)
    expect(inboxActions.closeWithoutAnswer).toHaveBeenCalledTimes(1)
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

  it('inboxTalk and inboxSay are for an open question only, and the fallback rejects them', async () => {
    const q = { key: 'kanban:main:t1', kind: 'blocked', title: 't', who: 'nim', board: 'main', taskId: 't1', at: 1 }
    const items = [q, { ...q, key: 'closed', closed: { at: 2, reason: 'answered' } }, { ...q, key: 'key', signal: { type: '2fa' } }]
    const ref = { storedId: 's1', profile: 'nim' }
    const talks = { find: vi.fn(async () => null), say: vi.fn(async () => ref) }
    registerIpc({ connection: { on: vi.fn(), getState: vi.fn() }, inbox: { on: vi.fn(), items: () => items }, http: {}, talks } as never)
    expect(await handlers.get(IPC.inboxTalk)!({}, q.key)).toBeNull()
    expect(talks.find).toHaveBeenCalledExactlyOnceWith(q)
    expect(await handlers.get(IPC.inboxSay)!({}, q.key, 'Why?', ['/a.png'])).toEqual(ref)
    expect(talks.say).toHaveBeenCalledExactlyOnceWith(q, 'Why?', ['/a.png'])
    for (const ch of [IPC.inboxTalk, IPC.inboxSay]) {
      for (const key of ['nope', 'closed']) await expect(handlers.get(ch)!({}, key, 'x')).rejects.toThrow('⟦inbox.itemGone⟧{}')
      await expect(handlers.get(ch)!({}, 'key', 'x')).rejects.toThrow('⟦inbox.notQuestion⟧{}')
    }
    registerFallbackIpc(new Error('boom'))
    for (const ch of [IPC.inboxTalk, IPC.inboxSay]) await expect(handlers.get(ch)!({}, q.key, 'x')).rejects.toThrow('boom')
  })

  it('a file of this Mac is copied for a message; only a staged one can be deleted, and not while it is sent', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ipc-files-')))
    setStagingDir(join(dir, 'staging'))
    try {
      registerIpc({ connection: { on: vi.fn(), getState: vi.fn() }, inbox: { on: vi.fn(), items: () => [] }, http: {} } as never)
      const [upload, forget] = [IPC.chatUploadFile, IPC.chatForgetFile].map((ch) => handlers.get(ch)!)
      const src = join(dir, 'film.mov')
      writeFileSync(src, 'film')
      const { path, size } = (await upload({}, src)) as { path: string; size: number }
      expect([size, path.startsWith(join(dir, 'staging')), existsSync(path)]).toEqual([4, true, true])
      for (const bad of ['film.mov', '', 7, undefined]) await expect(upload({}, bad), String(bad)).rejects.toThrow('⟦chat.notPlainFile⟧')
      await forget({}, src)
      expect(existsSync(src)).toBe(true)
      const release = holdStaged([path])
      await forget({}, path)
      await release()
      expect(existsSync(path)).toBe(true)
      await forget({}, path)
      expect(existsSync(path)).toBe(false)
      registerFallbackIpc(new Error('boom'))
      for (const ch of [IPC.chatUploadFile, IPC.chatForgetFile]) await expect(handlers.get(ch)!({}, src)).rejects.toThrow('boom')
    } finally {
      setStagingDir(STAGING_DIR)
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it.each(['did-navigate', 'destroyed', 'render-process-gone', 'did-navigate-in-page'])('a copy that the page no longer waits for is deleted: %s', async (what) => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ipc-files-')))
    setStagingDir(join(dir, 'staging'))
    const page = Object.assign(new EventEmitter(), { isDestroyed: () => false })
    OWN_EVENT.sender = page
    const real = promises.copyFile
    const copy = vi.spyOn(promises, 'copyFile').mockImplementation(async (...a) => {
      await real(...a)
      page.emit(what)
    })
    try {
      registerIpc({ connection: { on: vi.fn(), getState: vi.fn() }, inbox: { on: vi.fn(), items: () => [] }, http: {} } as never)
      writeFileSync(join(dir, 'film.mov'), 'film')
      const { path } = (await handlers.get(IPC.chatUploadFile)!({}, join(dir, 'film.mov'))) as { path: string }
      const stays = what === 'did-navigate-in-page'
      await vi.waitFor(() => expect(existsSync(path)).toBe(stays))
      // The same for one that was finished, and that the page may not have heard of; not for one that went out.
      copy.mockRestore()
      const [done, sent] = (await Promise.all([1, 2].map(() => handlers.get(IPC.chatUploadFile)!({}, join(dir, 'film.mov'))))) as { path: string }[]
      markSent([sent.path])
      page.emit(what)
      await vi.waitFor(() => expect([existsSync(done.path), existsSync(sent.path)]).toEqual([stays, true]))
      expect(page.listenerCount('did-navigate')).toBe(1)
    } finally {
      copy.mockRestore()
      OWN_EVENT.sender = undefined
      setStagingDir(STAGING_DIR)
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('fallback reports down and rejects actions with the startup error', async () => {
    registerFallbackIpc(new Error('boom'))
    expect(await handlers.get(IPC.getConn)!({})).toEqual({ server: 'down', auth: 'signed-out' })
    await expect(handlers.get(IPC.restartServer)!({})).rejects.toThrow('boom')
    await expect(handlers.get(IPC.login)!({})).rejects.toThrow('boom')
  })

  it('fallback mode rejects mobileStatus', async () => {
    registerFallbackIpc(new Error('boom'))
    for (const ch of [IPC.mobileStatus, IPC.mobileSetEnabled, IPC.mobileSetPublic, IPC.mobileDoorRetry, IPC.mobileAddressSeen, IPC.mobilePairStart, IPC.mobileDevices, IPC.mobileRevoke])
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

  it('dictation: the state, the call and the switch work in the window, a change reaches it; after a failed start they fail', async () => {
    const dictation = Object.assign(new EventEmitter(), { state: () => ({ state: 'ready' }), transcribe: vi.fn(async () => 'Hello.'), setOn: vi.fn(async () => ({ state: 'off', bytes: 1 })) })
    registerIpc({ connection: { on: vi.fn(), getState: vi.fn() }, inbox: { on: vi.fn(), items: () => [] }, http: {}, dictation } as never)
    expect(await handlers.get(IPC.dictationState)!({})).toEqual({ state: 'ready' })
    const sound = new Uint8Array(2)
    expect(await handlers.get(IPC.dictationTranscribe)!({}, sound)).toBe('Hello.')
    expect(dictation.transcribe).toHaveBeenCalledExactlyOnceWith(sound, undefined)
    expect(await handlers.get(IPC.dictationMaySwitch)!({})).toBe(true)
    expect(await handlers.get(IPC.dictationSetOn)!({}, false)).toEqual({ state: 'off', bytes: 1 })
    dictation.emit('changed', { state: 'ready' })
    expect(sent).toEqual([[IPC.dictationChanged, { state: 'ready' }]])
    registerFallbackIpc(new Error('boom'))
    for (const ch of [IPC.dictationState, IPC.dictationTranscribe, IPC.dictationMaySwitch, IPC.dictationSetOn]) await expect(handlers.get(ch)!({}, sound)).rejects.toThrow('boom')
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

    sent.length = 0 // what the calls above told the other windows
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

describe('edgeChatHandlers', () => {
  it('opens, starts and closes a chat as a client of its own', async () => {
    const chat = { open: vi.fn(), create: vi.fn(), close: vi.fn() }
    const t = edgeChatHandlers(chat as never)
    await t[IPC.chatOpen]('s', 'ember')
    await t[IPC.chatOpen]('s')
    expect(chat.open.mock.calls).toEqual([['s', 'ember', 'edge'], ['s', 'default', 'edge']])
    await t[IPC.chatClose]('s')
    expect(chat.close).toHaveBeenCalledWith('s', 'edge')
    await t[IPC.chatCreate]('ember', undefined, 'm1', undefined, 'p1')
    await t[IPC.chatCreate]('ember')
    expect(chat.create.mock.calls).toEqual([
      ['ember', undefined, 'm1', undefined, 'edge', { projectId: 'p1' }],
      ['ember', undefined, undefined, undefined, 'edge', {}]
    ])
  })
})

describe('two windows on one conversation', () => {
  const mk = () => {
    const chat = Object.assign(new EventEmitter(), { submit: vi.fn(async () => ({ status: 'streaming' })), steer: vi.fn(async () => ({ status: 'queued' })) })
    registerIpc({ connection: { on: vi.fn(), getState: vi.fn() }, inbox: { on: vi.fn(), items: () => [] }, http: {}, chat } as never)
    return chat
  }
  const said = () => sent.filter((x) => JSON.stringify(x).includes('"user.said"'))

  it('a message sent in one is told to the other, with where it was said', async () => {
    const chat = mk()
    await handlers.get(IPC.chatSubmit)!(OWN_EVENT, 's1', 'Hello', ['/a.png'])
    expect(JSON.stringify(said())).toContain(JSON.stringify({ storedId: 's1', type: 'user.said', payload: { from: 'desktop', text: 'Hello', files: ['/a.png'] } }))
    chat.submit.mockResolvedValueOnce({ status: 'readonly' })
    await handlers.get(IPC.chatSubmit)!(OWN_EVENT, 's1', 'Not taken')
    expect(said()).toHaveLength(1)
    chat.steer.mockResolvedValueOnce({ status: 'rejected' })
    await handlers.get(IPC.chatSteer)!(OWN_EVENT, 's1', 'Too late')
    expect(said()).toHaveLength(1)
  })

  it('what is written on a question\'s card is told to the other too, in the conversation it went to', async () => {
    const q = { key: 'k1', kind: 'blocked', title: 't', who: 'nim', board: 'main', taskId: 't1', at: 1 }
    const talks = { say: vi.fn(async () => ({ storedId: 's7', profile: 'nim' })) }
    registerIpc({ connection: { on: vi.fn(), getState: vi.fn() }, inbox: { on: vi.fn(), items: () => [q] }, http: {}, talks, chat: new EventEmitter() } as never)
    await handlers.get(IPC.inboxSay)!(OWN_EVENT, 'k1', 'Why?')
    expect(JSON.stringify(said())).toContain(JSON.stringify({ storedId: 's7', type: 'user.said', payload: { from: 'desktop', text: 'Why?' } }))
  })

  it('a question answered in one leaves the other', () => {
    mk().emit('settled', 's1', 'r1')
    expect(JSON.stringify(sent)).toContain(JSON.stringify({ storedId: 's1', type: 'request.cancel', payload: { id: 'r1' } }))
  })
})
