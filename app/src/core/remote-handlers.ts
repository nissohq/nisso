import type { SessionPatch, SessionsQuery } from '../shared/chat'
import type { PlatformUpdate } from '../shared/admin'
import type { CronJobInput, CronJobUpdates } from '../shared/cron'
import type { TaskPatch } from '../shared/home'
import { IPC } from '../shared/ipc'
import { LocalizedError } from '../shared/i18n/errors'
import { listDir, places, readFile } from '../main/files/fs-service'
import { createAdmin } from '../main/admin/admin'
import { createAllowlist } from '../main/admin/allowlist'
import { createUsage } from '../main/admin/usage'
import { stageFile } from '../main/chat/staging'
import { HindsightClient } from '../main/hindsight/client'
import { memoryViewSource, viewInfo, type MemoryViewSource } from '../main/memory/view'
import { createHome } from '../main/home'
import { createVaultCli } from '../main/vault/cli'
import { createVaultService, listProfiles } from '../main/vault/service'
import { currentEngine } from '../main/engine/current'
import { sessionSkills } from '../main/skills/session-skills'
import type { CoreServices } from './services'
import { gatewayHandlers } from './sync/control'

// The delivered arguments of a channel (after the event) arrive in the handler.
export type Handlers = Record<string, (...args: any[]) => unknown>

/** A read's optional profile: an empty or non-string value means the server default. */
export const prof = (p: unknown): string | undefined => (typeof p === 'string' && p ? p : undefined)

/** Writes never fall back to 'default': the caller must name the profile it is changing. */
export function writeProf(p: unknown): string {
  if (typeof p !== 'string' || !p.trim()) throw new LocalizedError('ipc.missingProfile')
  return p
}

/** Skill and MCP writes address one item by name: an empty name must never reach the server. */
export function writeName(n: unknown): string {
  const v = typeof n === 'string' ? n : ''
  if (!v.trim()) throw new LocalizedError('ipc.missingName')
  return v
}

/** The mem* channels over the active memory view (Task 28); with no memory (`none`) every read but memInfo fails
 * with `hindsight.memoryOff`. The source is resolved per call: a backend switch needs no new table. */
export function memHandlers(source: () => MemoryViewSource | null): Handlers {
  const src = (): MemoryViewSource => {
    const v = source()
    if (!v) throw new LocalizedError('hindsight.memoryOff')
    return v
  }
  const str = (v: unknown, d = ''): string => (typeof v === 'string' ? v : d)
  return {
    [IPC.memInfo]: async () => viewInfo(source()),
    [IPC.memBanks]: (profile: unknown) => src().banks(str(profile) || 'default'),
    [IPC.memStats]: (bank: unknown) => src().stats(str(bank)),
    [IPC.memTimeseries]: (bank: unknown, period: unknown) => src().timeseries(str(bank), str(period, '30d')),
    [IPC.memGraph]: (bank: unknown, limit: unknown, minCount: unknown) => src().graph(str(bank), Number(limit), Number(minCount)),
    [IPC.memEntity]: (bank: unknown, id: unknown) => src().entity(str(bank), str(id)),
    [IPC.memItems]: (bank: unknown, q: unknown) => {
      const o = (q && typeof q === 'object' ? q : {}) as Record<string, unknown>
      return src().items(str(bank), {
        type: typeof o.type === 'string' ? o.type : undefined,
        q: typeof o.q === 'string' ? o.q : undefined,
        entityId: typeof o.entityId === 'string' ? o.entityId : undefined,
        limit: typeof o.limit === 'number' ? o.limit : undefined,
        offset: typeof o.offset === 'number' ? o.offset : undefined
      })
    },
    [IPC.memDailyLog]: (bank: unknown, date: unknown) => src().dailyLog(str(bank), typeof date === 'string' && date ? date : null)
  }
}

/**
 * Remote IPC channels that stay on the Mac (they need a window, or a module that is
 * still Electron-bound). The headless server does not serve them; every other `'remote'` channel is in
 * `remoteHandlers`.
 */
export const MAC_ONLY_REMOTE: Record<string, string> = {
  getAppPrefs: 'app prefs include the macOS login item',
  setAppPrefs: 'app prefs include the macOS login item',
  docsPlaces: 'docs wiring is still Electron-bound (follow-up)',
  docsList: 'docs wiring is still Electron-bound (follow-up)',
  docsPrefs: 'docs wiring is still Electron-bound (follow-up)',
  botLifecycle: 'bot wiring is still Electron-bound (follow-up)',
  engineInfo: 'the engine table uses app.relaunch and shell (follow-up: server engine control)'
}

type Home = ReturnType<typeof createHome>
type Admin = ReturnType<typeof createAdmin>

/**
 * The handlers of every `'remote'` channel that needs no window, over the Electron-free core. The Mac's `buildAll`
 * spreads this table (sharing its `home` and `admin`); the headless server serves it to the phone bridge.
 */
export function remoteHandlers(s: CoreServices, shared: { home?: Home; admin?: Admin } = {}): Handlers {
  const home = shared.home ?? createHome(s.http)
  const admin = shared.admin ?? createAdmin(s.http)
  const allowlist = createAllowlist(s.http)
  const usage = createUsage(s.http)
  // Only the overview is remote: adding a login (a pty) stays on the Mac.
  const vault = createVaultService(createVaultCli(), async () => {
    throw new LocalizedError('ipc.invalidTarget')
  }, listProfiles)
  const hs = new HindsightClient()
  const cron = s.cron
  const actions = s.inboxActions
  const find = (key: string) => {
    const item = s.inbox.items().find((i) => i.key === key)
    if (!item) throw new LocalizedError('inbox.unknownItem')
    return item
  }
  return {
    // Spec 2026-12-12 §8: where each messaging bot polls (the Mac, its phone, the VPS's own web UI).
    ...gatewayHandlers(),
    [IPC.getConn]: () => s.connection.getState(),
    [IPC.restartServer]: async () => {
      await currentEngine().restartBackend()
      void s.connection.recheck()
    },
    [IPC.inbox]: () => s.inbox.items(),
    [IPC.approve]: async (key: string, note?: string) => actions.approve(find(key), note),
    [IPC.inboxReject]: async (key: string, note: string) => actions.reject(find(key), note),
    [IPC.inboxUnblock]: async (key: string, comment: string) => actions.unblock(find(key), String(comment ?? '')),
    [IPC.requestChanges]: async (key: string, text: string) => actions.requestChanges(find(key), text),
    [IPC.markRead]: async (key: string) => actions.markRead(find(key)),
    [IPC.inboxSnooze]: async (key: string, until: number | 'activity') => {
      if (until !== 'activity' && !(typeof until === 'number' && Number.isFinite(until))) throw new LocalizedError('inbox.invalidTime')
      return actions.snooze(find(key), until)
    },
    [IPC.inboxCloseNoAnswer]: async (key: string) => actions.closeWithoutAnswer(find(key), 'no-answer'),
    [IPC.inboxAnswerBlocked]: async (key: string, text: string) => actions.answerBlocked(find(key), String(text ?? '')),
    [IPC.inboxAnswerAsk]: async (key: string, text: string) => {
      const item = s.inbox.items().find((i) => i.key === key)
      if (!item) throw new LocalizedError('inbox.itemGone')
      if (item.kind !== 'ask') throw new LocalizedError('inbox.notQuestion')
      await s.asks.answer(key, String(text ?? ''))
    },
    [IPC.inboxRestartStuck]: async (key: string) => actions.restartStuck(find(key)),
    [IPC.inboxReleaseStuck]: async (key: string) => actions.releaseStuck(find(key)),
    [IPC.inboxDiscussion]: async (key: string) => {
      if (!s.discussions) throw new LocalizedError('inbox.discussionUnavailable')
      return s.discussions.open(find(key))
    },
    [IPC.bots]: () => home.bots(),
    [IPC.botProfiles]: () => home.profiles(),
    [IPC.recentSessions]: (limit?: number) => home.recentSessions(limit),
    [IPC.taskDetail]: (board: string, taskId: string) => home.taskDetail(board, taskId),
    [IPC.boards]: () => home.boards(),
    [IPC.sessionTasks]: (sessionId: string, profile?: string) => home.sessionTasks(String(sessionId), profile ? String(profile) : 'default'),
    [IPC.stuckTasks]: () => home.stuckTasks(),
    [IPC.reclaimTask]: async (board: string, taskId: string) => home.reclaimTask(writeName(board), writeName(taskId)),
    [IPC.resumeTask]: async (board: string, taskId: string, comment?: string) =>
      home.resumeTask(writeName(board), writeName(taskId), typeof comment === 'string' ? comment : undefined),
    [IPC.updateTask]: async (board: string, taskId: string, patch: TaskPatch) =>
      home.updateTask(writeName(board), writeName(taskId), patch && typeof patch === 'object' ? patch : {}),
    [IPC.commentTask]: async (board: string, taskId: string, text: string) =>
      home.commentTask(writeName(board), writeName(taskId), typeof text === 'string' ? text : ''),
    [IPC.assignees]: (board: string) => home.assignees(writeName(board)),
    [IPC.board]: (slug: string) => home.board(slug),
    [IPC.attachmentDataUrl]: (board: string, id: number) => home.attachmentDataUrl(board, id),
    [IPC.chatOpen]: (storedId: string, profile?: string) => s.chat.open(String(storedId), profile ? String(profile) : 'default'),
    [IPC.chatOlder]: (storedId: string, offset: number) => s.chat.older(String(storedId), Number(offset)),
    [IPC.chatCreate]: (profile?: string, title?: string, model?: string, cwd?: string) =>
      s.chat.create(
        profile ? String(profile) : 'default',
        typeof title === 'string' && title ? title : undefined,
        typeof model === 'string' && model ? model : undefined,
        typeof cwd === 'string' && cwd ? cwd : undefined
      ),
    [IPC.chatSubmit]: (storedId: string, text: string, attachments?: string[]) =>
      Array.isArray(attachments) && attachments.length
        ? s.chat.submit(String(storedId), String(text ?? ''), attachments.map(String))
        : s.chat.submit(String(storedId), String(text ?? '')),
    // Kept on this machine until send; file.attach hands it to the gateway (see chat/staging.ts).
    [IPC.chatUpload]: async (bytes: Uint8Array, filename: string) => {
      if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) throw new LocalizedError('common.emptyFile')
      return stageFile(bytes, String(filename ?? ''))
    },
    [IPC.chatSteer]: (storedId: string, text: string) => s.chat.steer(String(storedId), String(text ?? '')),
    [IPC.chatInterrupt]: (storedId: string) => s.chat.interrupt(String(storedId)),
    [IPC.chatRespond]: async (requestId: string, result: object) => s.chat.respond(String(requestId), result),
    [IPC.chatClose]: async (storedId: string) => s.chat.close(String(storedId)),
    [IPC.chatLearnedSkills]: (storedId: string, profile: string) => sessionSkills(s.engine.home(), String(profile || 'default'), String(storedId ?? '')),
    [IPC.chatUsage]: (storedId: string) => s.chat.usage(String(storedId)),
    [IPC.chatContextBreakdown]: (storedId: string) => s.chat.contextBreakdown(String(storedId)),
    [IPC.chatCommands]: (profile: string, storedId?: string) => s.chat.commands(String(profile || 'default'), storedId ? String(storedId) : undefined),
    [IPC.chatSlash]: (storedId: string, command: string) => s.chat.slash(String(storedId), String(command ?? '')),
    [IPC.sessions]: (query?: SessionsQuery) => s.chat.sessions(query && typeof query === 'object' ? query : {}),
    [IPC.sessionsPage]: (query?: SessionsQuery) => s.chat.sessionsPage(query && typeof query === 'object' ? query : {}),
    [IPC.sessionUpdate]: (id: string, profile: string, patch: SessionPatch) =>
      s.chat.updateSession(String(id), String(profile || 'default'), patch && typeof patch === 'object' ? { ...(typeof patch.title === 'string' ? { title: patch.title } : {}), ...(typeof patch.pinned === 'boolean' ? { pinned: patch.pinned } : {}) } : {}),
    [IPC.sessionDelete]: (id: string, profile: string) => s.chat.deleteSession(String(id), String(profile || 'default')),
    [IPC.chatStatus]: () => s.chat.status(),
    [IPC.hsBanks]: (profile: string) => hs.banks(String(profile || 'default')),
    [IPC.hsStats]: (bank: string) => hs.stats(String(bank)),
    [IPC.hsTimeseries]: (bank: string, period: string) => hs.timeseries(String(bank), String(period ?? '30d')),
    [IPC.hsGraph]: (bank: string, limit: number, minCount: number) => hs.entityGraph(String(bank), Number(limit), Number(minCount)),
    [IPC.hsEntity]: (bank: string, id: string) => hs.entity(String(bank), String(id)),
    [IPC.hsMemories]: (bank: string, q: Record<string, unknown>) =>
      hs.memories(String(bank), {
        type: typeof q?.type === 'string' ? q.type : undefined,
        q: typeof q?.q === 'string' ? q.q : undefined,
        entityId: typeof q?.entityId === 'string' ? q.entityId : undefined,
        limit: typeof q?.limit === 'number' ? q.limit : undefined,
        offset: typeof q?.offset === 'number' ? q.offset : undefined
      }),
    ...memHandlers(() => memoryViewSource(s.engine, s.prefs, { hs })),
    [IPC.botAvatar]: (profile: string) => s.chat.avatar(String(profile ?? '')),
    [IPC.setBotAvatar]: (profile: string, dataUrl: string | null) =>
      s.chat.setAvatar(String(profile ?? ''), typeof dataUrl === 'string' && dataUrl.startsWith('data:image/') ? dataUrl : null),
    [IPC.chatImage]: (path: string, profile?: string) => home.imageDataUrl(String(path ?? ''), profile ? String(profile) : undefined),
    [IPC.fsList]: (path: string, showHidden?: boolean) => listDir(String(path ?? ''), Boolean(showHidden)),
    [IPC.fsRead]: (path: string) => readFile(String(path ?? '')),
    [IPC.fsPlaces]: () => places(),
    [IPC.adminSkills]: (profile?: string) => admin.skills(prof(profile)),
    [IPC.adminSkillContent]: (name: string, profile?: string) => admin.skillContent(String(name ?? ''), prof(profile)),
    [IPC.adminSetSkillEnabled]: async (name: string, enabled: boolean, profile?: string) =>
      admin.setSkillEnabled(writeName(name), enabled === true, writeProf(profile)),
    [IPC.adminSaveSkillContent]: async (name: string, content: string, base: string, profile?: string) => {
      const n = writeName(name)
      const p = writeProf(profile)
      if (typeof base !== 'string') throw new LocalizedError('ipc.missingBase')
      return admin.saveSkillContent(n, String(content ?? ''), p, base)
    },
    [IPC.adminMcpServers]: (profile?: string) => admin.mcpServers(prof(profile)),
    [IPC.adminSetMcpEnabled]: async (name: string, enabled: boolean, profile?: string) =>
      admin.setMcpEnabled(writeName(name), enabled === true, writeProf(profile)),
    [IPC.adminMemoryEntries]: (profile?: string) => admin.memoryEntries(prof(profile)),
    [IPC.adminMemoryEntry]: (id: string, profile?: string) => admin.memoryEntry(String(id ?? ''), prof(profile)),
    [IPC.adminSaveMemory]: async (id: string, content: string, profile?: string) =>
      admin.saveMemory(String(id ?? ''), String(content ?? ''), writeProf(profile)),
    [IPC.adminDeleteMemory]: async (id: string, profile?: string) => admin.deleteMemory(String(id ?? ''), writeProf(profile)),
    [IPC.adminModelInfo]: (profile?: string) => admin.modelInfo(prof(profile)),
    [IPC.adminModelOptions]: (profile?: string) => admin.modelOptions(prof(profile)),
    [IPC.adminSetModel]: async (provider: string, model: string, confirm?: boolean, profile?: string) =>
      admin.setModel(String(provider ?? ''), String(model ?? ''), confirm === true, writeProf(profile)),
    [IPC.adminSetModelEffort]: async (effort: string, profile?: string) => admin.setModelEffort(String(effort ?? ''), writeProf(profile)),
    [IPC.adminProfiles]: () => admin.profiles(),
    [IPC.adminRecentArtifactsSource]: (limit?: number, profile?: string) =>
      admin.recentArtifactsSource(typeof limit === 'number' ? limit : undefined, prof(profile)),
    [IPC.adminSoul]: (profile?: string) => admin.soul(writeProf(profile)),
    [IPC.adminSaveSoul]: async (profile?: string, content?: string) => admin.saveSoul(writeProf(profile), String(content ?? '')),
    [IPC.adminSaveDescription]: async (profile?: string, description?: string) => admin.saveDescription(writeProf(profile), String(description ?? '')),
    [IPC.adminRenameProfile]: async (profile?: string, newName?: string) => admin.renameProfile(writeProf(profile), writeName(newName)),
    [IPC.adminToolsets]: (profile?: string) => admin.toolsets(prof(profile)),
    [IPC.adminSetToolset]: async (name: string, enabled: boolean, profile?: string) => admin.setToolset(writeName(name), enabled === true, writeProf(profile)),
    [IPC.adminMessagingPlatforms]: (profile?: string) => admin.messagingPlatforms(prof(profile)),
    [IPC.adminUpdatePlatform]: async (id: string, update: PlatformUpdate, profile?: string) =>
      admin.updatePlatform(writeName(id), update && typeof update === 'object' ? update : {}, writeProf(profile)),
    [IPC.adminTestPlatform]: async (id: string, profile?: string) => admin.testPlatform(writeName(id), writeProf(profile)),
    [IPC.adminEnvKeys]: (profile?: string) => admin.envKeys(prof(profile)),
    [IPC.usage]: (days: unknown) => usage.usage(days === 30 ? 30 : 7),
    [IPC.allowlistGet]: (profile?: string) => allowlist.get(writeProf(profile)),
    [IPC.allowlistRemove]: async (profile?: string, entry?: string) => allowlist.remove(writeProf(profile), writeName(entry)),
    [IPC.vaultOverview]: () => vault.overview(),
    [IPC.cronJobs]: (profile?: string) => cron.cronJobs(prof(profile) ?? 'all'),
    [IPC.cronRuns]: (jobId: string, limit?: number, profile?: string) =>
      cron.cronRuns(writeName(jobId), typeof limit === 'number' ? limit : undefined, prof(profile)),
    [IPC.cronDeliveryTargets]: (profile?: string) => cron.cronDeliveryTargets(prof(profile)),
    [IPC.cronCreate]: async (input: CronJobInput, profile?: string) => cron.cronCreate(input && typeof input === 'object' ? input : ({} as CronJobInput), writeProf(profile)),
    [IPC.cronUpdate]: async (id: string, updates: CronJobUpdates, profile?: string) =>
      cron.cronUpdate(writeName(id), updates && typeof updates === 'object' ? updates : {}, writeProf(profile)),
    [IPC.cronPause]: async (id: string, profile?: string) => cron.cronPause(writeName(id), writeProf(profile)),
    [IPC.cronResume]: async (id: string, profile?: string) => cron.cronResume(writeName(id), writeProf(profile)),
    [IPC.cronTrigger]: async (id: string, profile?: string) => cron.cronTrigger(writeName(id), writeProf(profile)),
    [IPC.cronCancel]: async (id: string, profile?: string) => cron.cronCancel(writeName(id), writeProf(profile)),
    [IPC.cronDelete]: async (id: string, profile?: string) => cron.cronDelete(writeName(id), writeProf(profile)),
  }
}
