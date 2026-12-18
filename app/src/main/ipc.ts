import { basename, isAbsolute, join } from 'node:path'
import { copyForPage } from './chat/page-copies'
import { forgetStaged } from './chat/staging'
import { sharingAvailable } from './app-env'
import { createBroadcaster } from './broadcast'
import { broadcaster } from './broadcast-electron'
import { electronHost } from './host-electron'
import { userName } from './user-name'
import { app, BrowserWindow, clipboard, dialog, ipcMain, powerMonitor, shell } from 'electron'
import { SAID, type Said } from '../shared/chat'
import type { ChatEvent, ChatStatus, ServerRequest } from '../shared/chat'
import type { AppPrefsPatch } from '../shared/admin'
import { IPC } from '../shared/ipc'
import { MAIN_BOT } from '../shared/main-bot'
import { dialogParent, EDGE_CLIENT } from './edge/edge-window'
import { askingPage, handleIpc } from './ipc-guard'
import { searchFiles } from './files/file-search'
import { normPath, openTarget } from './files/fs-service'
import { createAdmin } from './admin/admin'
import { createSkillOps } from './skills/skill-ops'
import { createCronAdmin } from './admin/cron'
import { createHome } from './home'
import { InboxActions } from './inbox/actions'
import { runNativeLogin } from './engine-api/login'
import type { Services } from './services'
import type { OwnerTurns } from './mcp/owner-turn'
import { appsHandlers } from './apps/ipc'
import { wiredDocsHandlers } from './docs/wiring'
import { watchApprovals } from './screen/hold'
import { appScreenHold } from './screen/wiring'
import { browserPlaceSwitch } from './browser/wiring'
import { screenHandlers } from './screen/ipc'
import { createPlace } from './screen/place'
import { createScreenStatus } from './screen/status'
import type { VaultLoginInput } from '../shared/vault'
import { addVaultLogin } from './vault/add'
import { createVaultCli } from './vault/cli'
import { LocalizedError, encodeError } from '../shared/i18n/errors'
import { createVaultService, listProfiles } from './vault/service'
import { botHandlers, BOT_CHANNELS } from './bots/wiring'
import { currentEngine } from './engine/current'
import { engineHandlers } from './engine/ipc'
import { autoInstallKinds, ENGINE_TEST_BUILD } from './engine/test-build'
import { trackEngineInstall } from './engine/readiness'
import { readEngineState } from './engine/state'
import { homebaseHandlers } from './homebase/ipc'
import { homebaseDeps } from './homebase/wiring'
import { HOMEBASE_ITEM_KEY } from '../core/homebase/items'
import { importHandlers } from './importer/ipc'
import { onboardingHandlers } from './onboarding/ipc'
import { listProviderChoices } from './onboarding/providers'
import { bindOnboardingInstaller } from './onboarding/wiring'
import { nissoEmbedderStatus } from './memory/nisso-view'
import { builtinLayout } from './engine/paths'
import { loadLock } from './engine/lock'
import { runEngineUpgrade } from './engine/upgrade'
import type { Engine } from './engine/types'
import { botDeleted } from '../core/sync/guard'
import { readFolderState } from '../shared/projects'
import { headlessHandlers, remoteHandlers, writeName, writeProf, type Handlers } from '../core/remote-handlers'
import type { CoreServices } from '../core/services'
import { SHARING_GUEST_METHODS } from '../shared/sharing-guest'
import { SHARING_HOST_METHODS } from '../shared/sharing-host'
import { Connections } from './sharing/guest/connections'
import { sharingGuestHandlers } from './sharing/guest/ipc'
import { TurnWindows } from './sharing/guest/mcp-gate'
import { GuestMcp } from './sharing/guest/mcp-lend'
import { createRunner } from './sharing/guest/mcp-runner'
import { routeRemote } from './sharing/guest/route'
import { sharingHostHandlers } from './sharing/host-ipc'

export type { Handlers }

function register(handlers: Handlers, edge: Handlers = {}): void {
  for (const [channel, fn] of Object.entries(handlers)) {
    handleIpc(channel, fn, edge[channel])
  }
}

/** The chat channels that count who has a conversation open, for the edge windows. */
export function edgeChatHandlers(chat: Pick<Services['chat'], 'open' | 'create' | 'close'>): Handlers {
  const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined)
  return {
    [IPC.chatOpen]: (id: unknown, profile?: unknown) => chat.open(String(id), str(profile) ?? 'default', EDGE_CLIENT),
    [IPC.chatCreate]: (profile?: unknown, title?: unknown, model?: unknown, cwd?: unknown, projectId?: unknown) =>
      chat.create(str(profile) ?? 'default', str(title), str(model), str(cwd), EDGE_CLIENT, str(projectId) ? { projectId: str(projectId) } : {}),
    [IPC.chatClose]: async (id: unknown) => chat.close(String(id), EDGE_CLIENT)
  }
}

/** OTP: a string, null (no authenticator key) or undefined (missing: the service rejects it). */
const otpArg = (o: unknown): string | null | undefined => (typeof o === 'string' ? o : o === null ? null : undefined)

const EXTERNAL_PROTOCOLS = new Set(['http:', 'https:', 'mailto:'])

export function openExternalChecked(url: unknown): Promise<void> {
  let u: URL
  try {
    u = new URL(String(url))
  } catch {
    return Promise.reject(new LocalizedError('ipc.invalidUrl'))
  }
  if (!EXTERNAL_PROTOCOLS.has(u.protocol)) return Promise.reject(new LocalizedError('ipc.urlNotAllowed'))
  return shell.openExternal(u.toString())
}

/** Chats whose computer_use approvals the Screen hold already watches (the table may be built twice). */
const watched = new WeakSet<object>()

/** One engine handler table per engine: it subscribes to the engine's status (the table may be built twice). */
const engineTables = new WeakMap<Engine, Handlers>()
function engineTable(s: Services): Handlers {
  if (!s.engine) return {}
  let t = engineTables.get(s.engine)
  if (!t) {
    t = engineHandlers({
      engine: s.engine,
      prefs: s.prefs,
      layout: builtinLayout(app.getPath('userData')),
      lock: loadLock(),
      inbox: s.inbox,
      openPath: (p) => shell.openPath(p),
      send: (ch, ...a) => broadcaster.send(ch, ...a),
      afterRestart: () => void s.connection.recheck(),
      chatBusy: () => s.chat.runningTurns() > 0,
      alone: s.importer && ((update, signal) => s.importer!.gate.update(update, signal)),
      // Nisso memory's embedder status of the default profile (read-only node:sqlite).
      embedderInfo: () => (s.engine.mode === 'builtin' ? nissoEmbedderStatus(s.engine.home()) : null),
      // Packaged: extraResources; dev: app/build (generated by `pnpm notices`, gitignored).
      // Manual upgrade retry from the Engine section; a quit aborts it like the launch upgrade.
      retryUpgrade: async () => {
        const abort = new AbortController()
        app.once('before-quit', () => abort.abort())
        await runEngineUpgrade(s.engine, { layout: builtinLayout(app.getPath('userData')), lock: loadLock(), signal: abort.signal, manual: true, alone: s.importer && ((update, signal) => s.importer!.gate.update(update, signal)) })
      },
      noticesFile: app.isPackaged ? join(process.resourcesPath, 'THIRD_PARTY_NOTICES.txt') : join(app.getAppPath(), 'build', 'THIRD_PARTY_NOTICES.txt')
    })
    engineTables.set(s.engine, t)
    // Every install (Settings, the wizard, the test build) tells the engine gate the engine is on its way up.
    const rawInstall = t[IPC.engineInstall]
    if (rawInstall) t[IPC.engineInstall] = (...a: unknown[]) => trackEngineInstall(Promise.resolve(rawInstall(...a)))
    const install = t[IPC.engineInstall]
    // The wizard installs through the same handler, so its progress and engineInfo pushes reach the window.
    if (install) bindOnboardingInstaller(async (kinds) => {
      await install(kinds)
    })
    // Coexistence test build only: install its packs without the wizard (headless check). Null in every normal build.
    const st = ENGINE_TEST_BUILD ? readEngineState(builtinLayout(app.getPath('userData'))) : null
    const kinds = st ? autoInstallKinds(ENGINE_TEST_BUILD, s.engine.mode, { core: st.core.active, memory: st.memory.active, memoryLocal: st.memoryLocal.active }) : []
    if (install && kinds.length) {
      console.info(`Engine test build: installing ${kinds.join(', ')} from the local kit`)
      void Promise.resolve(install(kinds)).catch((e) => console.error('Engine test build install failed:', e instanceof Error ? e.message : e))
    }
  }
  return t
}

/** One Settings › Home table per services (it keeps the running move's progress). */
const homebaseTables = new WeakMap<Services, Handlers>()
function homebaseTable(s: Services): Handlers {
  if (!s.engine) return {}
  let t = homebaseTables.get(s)
  if (!t) {
    const userData = app.getPath('userData')
    t = homebaseHandlers(
      homebaseDeps(s, {
        userData,
        send: (ch, ...a) => broadcaster.send(ch, ...a),
        relaunch: () => {
          app.relaunch()
          app.quit()
        },
        openExternal: (url) => shell.openExternal(url),
        conflict: () => s.inbox.items().some((i) => i.key === HOMEBASE_ITEM_KEY.conflict),
        // Development only: the lock's pinned server pack is downloaded on demand (spec 30 §1: not in the DMG).
        packDir: join(app.getAppPath(), 'out', 'server-pack')
      })
    )
    homebaseTables.set(s, t)
  }
  return t
}

/** A dialog on the window in use, when there is one. */
const dialogWindow = (): BrowserWindow | undefined => dialogParent(BrowserWindow.getFocusedWindow(), BrowserWindow.getAllWindows())

async function pickFolder(): Promise<string | null> {
  const win = dialogWindow()
  const opts = { properties: ['openDirectory' as const] }
  const r = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts)
  return r.canceled || !r.filePaths[0] ? null : r.filePaths[0]
}

async function saveFile(name: string): Promise<string | null> {
  const win = dialogWindow()
  const opts = { defaultPath: join(app.getPath('downloads'), basename(name)) }
  const r = win ? await dialog.showSaveDialog(win, opts) : await dialog.showSaveDialog(opts)
  return r.canceled || !r.filePath ? null : r.filePath
}

interface SharingTable {
  handlers: Handlers
  connections: Connections | null
  /** The turns this app started at the hosts: a call of the guest's own tools runs only within one. */
  windows: TurnWindows | null
}

/** One per services: lending bots and using lent ones keep their state in it. */
const sharingTables = new WeakMap<Services, SharingTable>()
function sharingTable(s: Services): SharingTable {
  if (!s.sharing || !sharingAvailable(app.isPackaged)) {
    const refuse = async (): Promise<never> => Promise.reject(new LocalizedError('sharing.unavailable'))
    const refused = [...SHARING_HOST_METHODS, ...SHARING_GUEST_METHODS].map((m) => [IPC[m], refuse])
    return { handlers: { ...Object.fromEntries(refused), [IPC.sharingAvailable]: async () => false }, connections: null, windows: null }
  }
  let t = sharingTables.get(s)
  if (!t) {
    const userData = app.getPath('userData')
    // Without the broadcaster's sinks: the phone never hears of a lent bot.
    const windows = createBroadcaster(() => BrowserWindow.getAllWindows())
    const send = (ch: string, ...a: unknown[]): void => windows.send(ch, ...a)
    const connections = new Connections({
      userData,
      secretBox: electronHost().secretBox,
      dev: !app.isPackaged,
      send,
      saveFile,
      onWake: (cb) => void powerMonitor.on('resume', cb)
    })
    // The guest's own MCP servers: nothing starts until the guest lends one to a live host that allows it.
    const turns = new TurnWindows(connections.clock)
    const mcp = new GuestMcp({ connections, windows: turns, runner: createRunner(), home: () => currentEngine().home(), userData, send })
    app.on('before-quit', () => {
      void mcp.close().catch(() => undefined) // its stdio children end with the app
      connections.close()
    })
    t = {
      handlers: { ...sharingHostHandlers({ services: s, userData, send, pickFolder }), ...sharingGuestHandlers(connections, mcp), [IPC.sharingAvailable]: async () => true },
      connections,
      windows: turns
    }
    sharingTables.set(s, t)
  }
  return t
}

/** The handler table as a value: one entry per IPC channel (the bridge reuses it, see mobile). */
export function buildHandlers(s: Services, extra: Handlers = {}): Handlers {
  return buildAll(s, extra).table
}

/** The IPC handler table. */
function buildAll(s: Services, extra: Handlers = {}): { table: Handlers } {
  const home = createHome(s.http)
  const admin = createAdmin(s.http)
  const skillOps = createSkillOps({ root: currentEngine().home(), open: (p) => shell.openPath(p) })
  const vault = createVaultService(createVaultCli(), (input, profile) => addVaultLogin(input, profile), listProfiles)
  const cron = s.cron ?? createCronAdmin(s.http)
  const screenHold = appScreenHold()
  if (s.chat && !watched.has(s.chat)) {
    watched.add(s.chat)
    watchApprovals(s.chat, screenHold)
  }
  const actions = s.inboxActions ?? new InboxActions(s.http, s.inbox, s.chat)
  if (s.asks && !actions.onAskClose) actions.onAskClose = (item) => s.asks.closeAsk(item)
  const table: Handlers = {
    // 30: every remote channel that needs no window lives in the core table (the headless server serves the same one).
    ...remoteHandlers({ ...s, cron, inboxActions: actions } as CoreServices, { home, admin }),
    ...headlessHandlers(s),
    [IPC.login]: () => runNativeLogin(s.baseUrl, s.auth, (url) => shell.openExternal(url)),
    [IPC.openExternal]: (url: string) => openExternalChecked(url),
    [IPC.searchFiles]: (query: string) => searchFiles(String(query ?? '')),
    [IPC.revealInFinder]: async (path: string) => {
      const p = String(path ?? '')
      if (!p.trim()) throw new LocalizedError('common.notFound')
      shell.showItemInFolder(normPath(p))
    },
    [IPC.openExternalPath]: async (path: string) => {
      const t = await openTarget(String(path ?? ''))
      if ('error' in t) {
        if (t.reveal) shell.showItemInFolder(t.reveal)
        throw new Error(t.error)
      }
      const err = await shell.openPath(t.path)
      if (err) throw new Error(err)
    },
    // Only for this Mac's own window: the path is that of a file picked there (preload/upload-file.ts).
    [IPC.chatUploadFile]: async (path: unknown) => {
      if (typeof path !== 'string' || !isAbsolute(path)) throw new LocalizedError('chat.notPlainFile')
      return copyForPage(askingPage(), path)
    },
    [IPC.chatForgetFile]: async (path: unknown) => {
      if (typeof path === 'string') await forgetStaged(path)
    },
    [IPC.copyText]: async (text: string) => {
      clipboard.writeText(String(text ?? ''))
    },
    [IPC.adminSetEnvKey]: async (key: string, value: string, profile?: string) => admin.setEnvKey(writeName(key), String(value ?? ''), writeProf(profile)),
    [IPC.adminDeleteEnvKey]: async (key: string, profile?: string) => admin.deleteEnvKey(writeName(key), writeProf(profile)),
    [IPC.skillArchive]: async (profile?: string, name?: string) => skillOps.archive(writeProf(profile), writeName(name)),
    [IPC.skillCopy]: async (fromProfile?: string, name?: string, toProfiles?: string[], overwrite?: boolean) =>
      skillOps.copy(writeProf(fromProfile), writeName(name), Array.isArray(toProfiles) ? toProfiles.map((p) => writeProf(p)) : [], overwrite === true),
    [IPC.skillOpen]: async (profile?: string, name?: string) => skillOps.skillOpen(writeProf(profile), writeName(name)),
    // Password/OTP: passed on by the register() that does not log; stored and printed nowhere.
    [IPC.vaultAdd]: async (input: VaultLoginInput, profiles: string[]) =>
      vault.addKey(input && typeof input === 'object' ? input : ({} as VaultLoginInput), Array.isArray(profiles) ? profiles.map((p) => writeProf(p)) : []),
    [IPC.vaultSetAccess]: async (id: string, profile: string, on: boolean, password?: string, otp?: string | null) =>
      vault.setAccess(String(id ?? ''), writeProf(profile), on === true, typeof password === 'string' ? password : undefined, otpArg(otp)),
    [IPC.vaultChangePassword]: async (id: string, password: string, otp?: string | null) =>
      vault.changePassword(String(id ?? ''), String(password ?? ''), otpArg(otp) as string | null),
    [IPC.vaultRemove]: async (id: string) => vault.removeKey(String(id ?? '')),
    [IPC.signOut]: async () => {
      s.auth.signOut()
    },
    [IPC.presence]: async () => s.presence?.current() ?? null,
    [IPC.presenceAck]: async (at?: unknown) => {
      if (typeof at === 'number') s.presence?.ack(at)
    },
    [IPC.userName]: async () => userName(),
    [IPC.getAppPrefs]: async () => s.appPrefs.get(),
    [IPC.setAppPrefs]: async (patch?: AppPrefsPatch) => s.appPrefs.set(patch && typeof patch === 'object' ? patch : {}),
    [IPC.pickFolder]: () => pickFolder(),
    [IPC.projectsImportFolders]: async (v: unknown) => s.projects.importFolders(readFolderState(v)),
    [IPC.projectFolder]: async (id: unknown) => s.projects.ensureFolder(writeName(id)),
    [IPC.projectTakeDoc]: async (id: unknown, path: unknown) => s.projects.takeDoc(writeName(id), writeName(path)),
    // Round 24: bot create, delete, pause/resume (main/bots).
    ...botHandlers({
      admin,
      cron,
      prefs: s.prefs,
      serverVersion: async () => String((await s.http.get<{ version?: string }>('/api/health'))?.version ?? ''),
      setAvatar: (p, url) => s.chat.setAvatar(p, url),
      kanbanTasks: async (name) => {
        let n = 0
        for (const b of await home.boards()) {
          const v = await home.board(b.slug)
          for (const c of v.columns) n += c.tasks.filter((t) => t.assignee === name && t.status !== 'done' && t.status !== 'archived').length
        }
        return n
      },
      afterDelete: (bot) => {
        s.importer?.map.remove(bot)
        botDeleted(bot)
        broadcaster.send(IPC.inboxChanged, s.inbox.items())
      }
    }),
    ...importHandlers(s.importer ? { ...s.importer, pickFolder } : null),
    // Later tasks: one new row here.
    ...appsHandlers(s.apps),
    ...wiredDocsHandlers(),
    ...screenHandlers({
      status: createScreenStatus({ http: s.http, osVersion: () => process.getSystemVersion?.() ?? '' }),
      place: createPlace({
        toolsets: (p) => admin.toolsets(p),
        setToolset: (n, e, p) => admin.setToolset(n, e, p),
        // The browser part changes the toolset and browser.cdp_url together (once the browser has started).
        setBrowser: (p, on) => browserPlaceSwitch()?.(p, on) ?? admin.setToolset('browser', on, p)
      }),
      hold: screenHold,
      openSettings: (url) => shell.openExternal(url)
    }),
    ...engineTable(s),
    ...homebaseTable(s),
    ...sharingTable(s).handlers,
    ...(s.onboarding ? onboardingHandlers(s.onboarding, { providers: () => listProviderChoices(s.http, admin) }) : {}),
    ...extra
  }
  const renameBot = table[IPC.adminRenameProfile] as (bot: unknown, to: unknown) => Promise<{ name: string }>
  table[IPC.adminRenameProfile] = async (bot: unknown, to: unknown) => {
    const r = await renameBot(bot, to)
    s.prefs.botRenamed(String(bot ?? '').trim(), r.name)
    return r
  }
  const { importer } = s
  if (importer) {
    const rename = table[IPC.adminRenameProfile] as (bot: unknown, to: unknown) => Promise<{ name: string }>
    const remove = table[IPC.botDelete]
    const idOf = (bot: unknown) => String(bot ?? '').trim()
    table[IPC.adminRenameProfile] = (bot: unknown, to: unknown) =>
      importer.run.changeBot(idOf(bot), async () => {
        const r = await rename(bot, to)
        // The main bot only gets another shown name.
        if (idOf(bot) !== MAIN_BOT) importer.map.rename(idOf(bot), r.name)
        return r
      })
    table[IPC.botDelete] = (bot: unknown, ...rest: unknown[]) => importer.run.changeBot(idOf(bot), async () => remove(bot, ...rest))
  }
  return { table }
}

/** The table whose messages count as said in this Mac's window, or elsewhere (the phone bridge). */
function heard(table: Handlers, turns: OwnerTurns | undefined, from: 'desk' | 'elsewhere'): Handlers {
  if (!turns) return table
  const wrap = (ch: string) => (...a: unknown[]) => {
    turns.said(a[0], from)
    return table[ch](...a)
  }
  return { ...table, [IPC.chatSubmit]: wrap(IPC.chatSubmit), [IPC.chatSteer]: wrap(IPC.chatSteer), [IPC.chatSlash]: wrap(IPC.chatSlash) }
}

/** Tells this Mac's other windows what the owner said in one of them; the engine sends only the answer. */
function told(table: Handlers, from: Said['from']): Handlers {
  const say = (id: unknown, text: unknown, files: unknown): void => {
    const payload: Said = { from, text: String(text), ...(Array.isArray(files) && files.length ? { files: files.map(String) } : {}) }
    broadcaster.send(IPC.chatEvent, { storedId: String(id), type: SAID, payload } satisfies ChatEvent)
  }
  const wrap = (ch: string) => async (id: unknown, text: unknown, files?: unknown, ...rest: unknown[]) => {
    const r = (await (files === undefined && !rest.length ? table[ch](id, text) : table[ch](id, text, files, ...rest))) as { status?: string } | undefined
    if (r?.status !== 'readonly' && r?.status !== 'rejected') say(id, text, files)
    return r
  }
  return {
    [IPC.chatSubmit]: wrap(IPC.chatSubmit),
    [IPC.chatSteer]: wrap(IPC.chatSteer),
    // Written on a question's card: which conversation it went to is known only afterwards.
    [IPC.inboxSay]: async (key: unknown, text: unknown, files?: unknown, seen?: unknown) => {
      const r = (await table[IPC.inboxSay](key, text, files, seen)) as { storedId: string }
      say(r.storedId, text, files)
      return r
    }
  }
}

export function registerIpc(s: Services, extra: Handlers = {}): Handlers {
  const { table } = buildAll(s, extra)
  const { connections, windows } = sharingTable(s)
  // The returned table, which the phone bridge gets, knows no remote bot.
  const desk = heard(table, s.ownerTurns, 'desk')
  const here = connections ? routeRemote(desk, connections, windows ?? undefined) : desk
  register({ ...here, ...told(here, 'desktop') }, s.chat ? { ...edgeChatHandlers(s.chat), ...told(here, 'edge') } : {})

  s.connection.on('state', (state) => {
    broadcaster.send(IPC.conn, state)
  })
  const broadcast = (channel: string, ...args: unknown[]) => broadcaster.send(channel, ...args)
  s.chat?.on('event', (e: ChatEvent) => broadcast(IPC.chatEvent, e))
  // Answered in one window, or elsewhere: the others drop the question.
  s.chat?.on('settled', (storedId: string, id: string) => broadcast(IPC.chatEvent, { storedId, type: 'request.cancel', payload: { id } } satisfies ChatEvent))
  s.chat?.on('request', (storedId: string, req: ServerRequest) => broadcast(IPC.chatRequest, storedId, req))
  s.chat?.on('status', (st: ChatStatus) => broadcast(IPC.chatStatusChanged, st))
  s.apps?.on('changed', () => broadcast(IPC.appsChanged))
  s.projects?.on('changed', () => broadcast(IPC.projectsChanged))
  s.dictation?.on('changed', (st) => broadcast(IPC.dictationChanged, st))
  s.onboarding?.on('state', (st) => broadcast(IPC.onboardingStateChanged, st))
  s.importer?.run.on('state', (st) => broadcast(IPC.importStateChanged, st))
  s.inbox.on('changed', () => {
    const items = s.inbox.items()
    broadcaster.send(IPC.inboxChanged, items)
  })
  return heard(table, s.ownerTurns, 'elsewhere')
}

// A window is shown after a failed start too: the renderer shows the server error bar.
export function registerFallbackIpc(error: unknown): void {
  const rejecting = [
    IPC.login, IPC.restartServer, IPC.approve, IPC.inboxReject, IPC.inboxUnblock, IPC.requestChanges, IPC.markRead, IPC.inboxDiscussion, IPC.inboxTalk, IPC.inboxSay,
    IPC.inboxSnooze, IPC.inboxCloseNoAnswer, IPC.inboxAnswerBlocked, IPC.inboxAnswerAsk, IPC.inboxRestartStuck, IPC.inboxReleaseStuck,
    IPC.board, IPC.taskDetail, IPC.attachmentDataUrl, IPC.openExternal, IPC.reclaimTask, IPC.resumeTask, IPC.updateTask, IPC.commentTask, IPC.assignees,
    IPC.chatOpen, IPC.chatOlder, IPC.chatCreate, IPC.chatSubmit, IPC.chatUpload, IPC.chatUploadFile, IPC.chatForgetFile, IPC.chatSteer, IPC.chatInterrupt, IPC.chatRespond, IPC.chatClose, IPC.chatUsage, IPC.chatLearnedSkills, IPC.chatContextBreakdown, IPC.chatCommands, IPC.chatSlash, IPC.sessionUpdate, IPC.sessionDelete, IPC.chatImage, IPC.dictationState, IPC.dictationTranscribe, IPC.dictationSetOn, IPC.dictationMaySwitch, IPC.botAvatar, IPC.setBotAvatar, IPC.hsBanks, IPC.hsStats, IPC.hsTimeseries, IPC.hsGraph, IPC.hsEntity, IPC.hsMemories, IPC.memInfo, IPC.memBanks, IPC.memStats, IPC.memTimeseries, IPC.memGraph, IPC.memEntity, IPC.memItems, IPC.memDailyLog,
    IPC.fsRead, IPC.revealInFinder, IPC.openExternalPath, IPC.copyText,
    IPC.adminSkillContent, IPC.adminSetSkillEnabled, IPC.adminSaveSkillContent, IPC.adminSetMcpEnabled,
    IPC.adminMemoryEntry, IPC.adminSaveMemory, IPC.adminDeleteMemory, IPC.adminModelInfo, IPC.adminModelOptions,
    IPC.adminSetModel, IPC.adminSetModelEffort, IPC.cronRuns, IPC.cronCreate, IPC.cronUpdate, IPC.cronPause, IPC.cronResume, IPC.cronTrigger, IPC.cronCancel, IPC.cronDelete,
    IPC.projectItems, IPC.projectCreate, IPC.projectUpdate, IPC.projectRemove, IPC.projectLink, IPC.projectLeaveOut, IPC.projectDecide, IPC.projectsSetEnabled, IPC.projectsImportFolders, IPC.projectTaskCreate, IPC.projectFolder, IPC.projectTakeDoc,
    IPC.signOut, IPC.userName, IPC.getAppPrefs, IPC.setAppPrefs,
    IPC.mobileStatus, IPC.mobileSetEnabled, IPC.mobileSetPublic, IPC.mobileDoorRetry, IPC.mobileAddressSeen, IPC.mobilePairStart, IPC.mobileDevices, IPC.mobileRevoke, IPC.appsOpen, IPC.appsSetVersion, IPC.appsRemove, IPC.appsRename, IPC.appsList, IPC.appsReveal, IPC.appsUninstall, IPC.appsInstall, IPC.appsServerStatus, IPC.appsServerRetry, IPC.appsLegacyLaunchers, IPC.appsRelaunchers, IPC.updateState, IPC.updateRestart, IPC.updateCheck, IPC.updateDownload, IPC.updateSetAutoDownload,
    IPC.pickFolder,
    IPC.adminSoul, IPC.adminSaveSoul, IPC.adminSaveDescription, IPC.adminRenameProfile, IPC.adminSetToolset,
    IPC.adminUpdatePlatform, IPC.adminTestPlatform, IPC.adminSetEnvKey, IPC.adminDeleteEnvKey,
    IPC.vaultOverview, IPC.vaultAdd, IPC.vaultSetAccess, IPC.vaultChangePassword, IPC.vaultRemove,
    ...BOT_CHANNELS,
    IPC.browserState, IPC.browserSetEnabled, IPC.browserAttach, IPC.browserFreeze, IPC.browserNavigate, IPC.browserNav, IPC.browserTab, IPC.browserHold, IPC.browserTypeText, IPC.browserTakeoverAnswer, IPC.browserClearData,
    IPC.screenStatus, IPC.screenOpenSettings, IPC.screenGetPlace, IPC.screenSetPlace, IPC.screenHold, IPC.screenHoldState,
    IPC.engineInfo, IPC.engineInstall, IPC.engineInstallCancel, IPC.engineRestart, IPC.engineRetry, IPC.engineOpenLogs, IPC.engineNotices, IPC.engineUpgradeRetry, IPC.engineSetMemory, IPC.engineDeleteHindsightData,
    IPC.homebaseInfo, IPC.homebaseAddVps, IPC.homebaseMove, IPC.homebaseResolveConflict, IPC.homebaseResetCorrupt, IPC.homebaseHandsStatus, IPC.homebaseHandsEnable, IPC.homebaseHandsRevoke, IPC.homebaseOpenRemoteLogin, IPC.homebaseDeleteResting, IPC.homebaseGuestView, IPC.homebasePeerReachable, IPC.homebaseRebuildVps, IPC.homebaseUpdateVps, IPC.homebaseVpsHostKey, IPC.homebaseProbeVps, IPC.homebaseVpsSetup, IPC.homebaseVpsSetupConfirm, IPC.homebaseVpsSetupStart, IPC.homebaseVpsSetupCancel, IPC.homebaseVpsEdge, IPC.homebaseVpsPairCode, IPC.homebaseVpsDevices, IPC.homebaseVpsRevoke, IPC.homebaseVpsAuthLog, IPC.homebaseVpsRepair,
    IPC.syncStatus, IPC.syncSetActive, IPC.syncConflicts, IPC.syncSettleConflict, IPC.syncMcpPlaces, IPC.syncSetMcpPlace,
    IPC.onboardingState, IPC.onboardingAdvance, IPC.onboardingBack, IPC.onboardingProviders, IPC.onboardingSaveKey, IPC.onboardingClaudeStatus, IPC.onboardingClaudeLogin, IPC.onboardingClaudeLoginCancel, IPC.onboardingClaudeLoginUrl, IPC.onboardingClaudeLoginCode, IPC.onboardingDeviceStart, IPC.onboardingDevicePoll, IPC.onboardingDeviceCancel, IPC.onboardingUseSubscription, IPC.onboardingFirstTask, IPC.onboardingRestart, IPC.onboardingCancel,
    IPC.importSources, IPC.importPickFolder, IPC.importScan, IPC.importHindsight, IPC.importStart, IPC.importCancel, IPC.importState,
    IPC.sharingAvailable, ...[...SHARING_HOST_METHODS, ...SHARING_GUEST_METHODS].map((m) => IPC[m])
  ]
  // Replaceable also after a registerIpc that got only halfway.
  const lists = [IPC.getConn, IPC.inbox, IPC.bots, IPC.botProfiles, IPC.recentSessions, IPC.boards, IPC.sessionTasks, IPC.stuckTasks, IPC.sessions, IPC.sessionsPage, IPC.chatStatus, IPC.fsList, IPC.fsPlaces, IPC.searchFiles,
    IPC.adminSkills, IPC.adminMcpServers, IPC.adminMemoryEntries, IPC.adminProfiles, IPC.adminRecentArtifactsSource,
    IPC.adminToolsets, IPC.adminMessagingPlatforms, IPC.adminEnvKeys,
    IPC.cronJobs, IPC.cronDeliveryTargets, IPC.projects]
  for (const ch of [...lists, ...rejecting]) ipcMain.removeHandler(ch)
  const fail = () => Promise.reject(error instanceof Error ? error : new Error(String(error)))
  register({
    [IPC.getConn]: () => ({ server: 'down', auth: 'signed-out' }),
    [IPC.inbox]: () => null,
    [IPC.bots]: () => [],
    [IPC.botProfiles]: () => [],
    [IPC.recentSessions]: () => [],
    [IPC.boards]: () => [],
    [IPC.sessionTasks]: () => [],
    [IPC.stuckTasks]: () => [],
    [IPC.sessions]: () => [],
    [IPC.sessionsPage]: () => ({ sessions: [], state: 'ready' }),
    [IPC.chatStatus]: () => 'off',
    [IPC.fsList]: () => ({ entries: [], error: encodeError('common.unavailableDot') }),
    [IPC.fsPlaces]: () => [],
    [IPC.searchFiles]: () => [],
    // `null` = unavailable (like inbox): the tabs show "Unavailable.", not an empty list.
    [IPC.adminSkills]: () => null,
    [IPC.adminMcpServers]: () => null,
    [IPC.adminMemoryEntries]: () => null,
    [IPC.adminProfiles]: () => null,
    [IPC.adminRecentArtifactsSource]: () => null,
    [IPC.adminToolsets]: () => null,
    [IPC.adminMessagingPlatforms]: () => null,
    [IPC.adminEnvKeys]: () => null,
    [IPC.cronJobs]: () => [],
    [IPC.cronDeliveryTargets]: () => [],
    [IPC.projects]: () => ({ enabled: false, projects: [], proposals: [], sessions: {}, foldersImported: false, projectContext: false }),
    ...Object.fromEntries(rejecting.map((ch) => [ch, fail]))
  })
}
