import { contextBridge, ipcRenderer, webUtils } from 'electron'
import type { OtherMachine } from '../shared/machines-inbox'
import { uploadFile } from './upload-file'
import type { UpdateState } from '../shared/updates'
import type { ChatEvent, ChatStatus, ServerRequest } from '../shared/chat'
import type { DictationState } from '../shared/dictation'
import type { MobileStatus } from '../shared/mobile'
import type { InboxItem } from '../shared/inbox'
import type { DocChange, DocPresence } from '../shared/docs'
import type { CreateProgress } from '../shared/bots'
import type { BrowserState } from '../shared/browser'
import type { Lang } from '../shared/i18n/lang'
import type { ScreenHoldInfo } from '../shared/screen'
import type { EngineInfo, Progress } from '../shared/engine'
import type { MemoryHomeStatus, VpsUpdateStatus, VpsSetupState } from '../shared/homebase'
import type { MoveProgress } from '../shared/move'
import type { ImportState } from '../shared/importer'
import type { OnboardingState } from '../shared/onboarding'
import type { SharingOverview } from '../shared/sharing-host'
import type { ConnectionView, ToolQuestion } from '../shared/sharing-guest'
import { isEdgeTarget, type EdgeState } from '../shared/edge'
import type { AppPrefs } from '../shared/admin'
import type { VpsViewTo } from '../shared/vps-view'
import { mediaUrlOf } from '../shared/media'
import { IPC, type ConnState, type NissoApi, type PresenceInfo } from '../shared/ipc'

// openItem/openHome/openImport can arrive before React subscribes (window just created): keep the last one.
function buffered<T>(channel: string, accept: (v: unknown) => v is T) {
  let pending: { v: T } | null = null
  const listeners = new Set<(v: T) => void>()
  ipcRenderer.on(channel, (_e: unknown, v: unknown) => {
    if (!accept(v)) return
    if (listeners.size === 0) pending = { v }
    else for (const cb of listeners) cb(v)
  })
  return (cb: (v: T) => void): (() => void) => {
    listeners.add(cb)
    if (pending) {
      const { v } = pending
      pending = null
      cb(v)
    }
    return () => {
      listeners.delete(cb)
    }
  }
}
const onOpenItem = buffered(IPC.openItem, (v): v is string => typeof v === 'string')
const onOpenHome = buffered(IPC.openHome, (_v): _v is undefined => true)
const onOpenImport = buffered(IPC.openImport, (_v): _v is undefined => true)
const onEdgeTarget = buffered(IPC.edgeTarget, isEdgeTarget)
const onPresence = buffered(IPC.presence, (v): v is PresenceInfo => !!v && typeof v === 'object')

/** Push channel -> on<Name>(cb) returning unsubscribe. */
function subscribe<A extends unknown[]>(channel: string, cb: (...args: A) => void): () => void {
  const listener = (_e: unknown, ...args: unknown[]) => cb(...(args as A))
  ipcRenderer.on(channel, listener)
  return () => {
    ipcRenderer.removeListener(channel, listener)
  }
}

const nisso: NissoApi = {
  getConn: () => ipcRenderer.invoke(IPC.getConn),
  onConn: (cb) => {
    const listener = (_e: unknown, state: ConnState) => cb(state)
    ipcRenderer.on(IPC.conn, listener)
    return () => {
      ipcRenderer.removeListener(IPC.conn, listener)
    }
  },
  login: () => ipcRenderer.invoke(IPC.login),
  restartServer: () => ipcRenderer.invoke(IPC.restartServer),
  inbox: () => ipcRenderer.invoke(IPC.inbox),
  onInbox: (cb) => {
    const listener = (_e: unknown, items: InboxItem[]) => cb(items)
    ipcRenderer.on(IPC.inboxChanged, listener)
    return () => {
      ipcRenderer.removeListener(IPC.inboxChanged, listener)
    }
  },
  approve: (key, note) => ipcRenderer.invoke(IPC.approve, key, note),
  inboxReject: (key, note) => ipcRenderer.invoke(IPC.inboxReject, key, note),
  inboxUnblock: (key, comment) => ipcRenderer.invoke(IPC.inboxUnblock, key, comment),
  requestChanges: (key, text) => ipcRenderer.invoke(IPC.requestChanges, key, text),
  markRead: (key) => ipcRenderer.invoke(IPC.markRead, key),
  inboxSnooze: (key, until) => ipcRenderer.invoke(IPC.inboxSnooze, key, until),
  inboxCloseNoAnswer: (key, seen) => ipcRenderer.invoke(IPC.inboxCloseNoAnswer, key, seen),
  inboxAnswerBlocked: (key, text) => ipcRenderer.invoke(IPC.inboxAnswerBlocked, key, text),
  inboxAnswerAsk: (key, text, seen) => ipcRenderer.invoke(IPC.inboxAnswerAsk, key, text, seen),
  inboxRestartStuck: (key) => ipcRenderer.invoke(IPC.inboxRestartStuck, key),
  inboxRunHere: (key) => ipcRenderer.invoke(IPC.inboxRunHere, key),
  inboxMoveHere: (key) => ipcRenderer.invoke(IPC.inboxMoveHere, key),
  inboxReleaseStuck: (key) => ipcRenderer.invoke(IPC.inboxReleaseStuck, key),
  inboxDiscussion: (key) => ipcRenderer.invoke(IPC.inboxDiscussion, key),
  inboxTalk: (key) => ipcRenderer.invoke(IPC.inboxTalk, key),
  inboxSay: (key, text, attachments, seen) => ipcRenderer.invoke(IPC.inboxSay, key, text, attachments, seen),
  bots: () => ipcRenderer.invoke(IPC.bots),
  botProfiles: () => ipcRenderer.invoke(IPC.botProfiles),
  recentSessions: (limit) => ipcRenderer.invoke(IPC.recentSessions, limit),
  taskDetail: (board, taskId) => ipcRenderer.invoke(IPC.taskDetail, board, taskId),
  attachmentDataUrl: (board, id) => ipcRenderer.invoke(IPC.attachmentDataUrl, board, id),
  boards: () => ipcRenderer.invoke(IPC.boards),
  board: (slug) => ipcRenderer.invoke(IPC.board, slug),
  sessionTasks: (sessionId, profile) => ipcRenderer.invoke(IPC.sessionTasks, sessionId, profile),
  stuckTasks: () => ipcRenderer.invoke(IPC.stuckTasks),
  reclaimTask: (board, taskId) => ipcRenderer.invoke(IPC.reclaimTask, board, taskId),
  resumeTask: (board, taskId, comment) => ipcRenderer.invoke(IPC.resumeTask, board, taskId, comment),
  updateTask: (board, taskId, patch) => ipcRenderer.invoke(IPC.updateTask, board, taskId, patch),
  commentTask: (board, taskId, text) => ipcRenderer.invoke(IPC.commentTask, board, taskId, text),
  assignees: (board) => ipcRenderer.invoke(IPC.assignees, board),
  onBoardChanged: (cb) => {
    const listener = (_e: unknown, slug: unknown) => {
      if (typeof slug === 'string') cb(slug)
    }
    ipcRenderer.on(IPC.boardChanged, listener)
    return () => {
      ipcRenderer.removeListener(IPC.boardChanged, listener)
    }
  },
  openExternal: (url) => ipcRenderer.invoke(IPC.openExternal, url),
  onOpenItem: (cb) => onOpenItem(cb),
  onOpenHome: (cb) => onOpenHome(() => cb()),
  onOpenImport: (cb) => onOpenImport(() => cb()),
  presence: () => ipcRenderer.invoke(IPC.presence),
  presenceAck: (at) => ipcRenderer.invoke(IPC.presenceAck, at),
  onPresence: (cb) => onPresence(cb),
  onPaneCloseRequest: (cb) =>
    subscribe<[unknown]>(IPC.paneCloseRequest, (id) => {
      let handled = false
      try {
        handled = cb() === true
      } catch {
        /* not handled: main hides the window */
      }
      void ipcRenderer.invoke(IPC.paneCloseResult, id, handled)
    }),
  chatOpen: (storedId, profile) => ipcRenderer.invoke(IPC.chatOpen, storedId, profile),
  chatOlder: (storedId, offset) => ipcRenderer.invoke(IPC.chatOlder, storedId, offset),
  chatCreate: (profile, title, model, cwd, projectId) => ipcRenderer.invoke(IPC.chatCreate, profile, title, model, cwd, projectId),
  chatSubmit: (storedId, text, attachments) => ipcRenderer.invoke(IPC.chatSubmit, storedId, text, attachments),
  chatUpload: (bytes, filename, profile) => ipcRenderer.invoke(IPC.chatUpload, bytes, filename, profile),
  chatUploadFile: uploadFile({
    pathOf: (file) => webUtils.getPathForFile(file),
    copy: (path) => ipcRenderer.invoke(IPC.chatUploadFile, path),
    forget: (path) => ipcRenderer.invoke(IPC.chatForgetFile, path),
    sendBytes: (bytes, name, profile) => ipcRenderer.invoke(IPC.chatUpload, bytes, name, profile)
  }),
  chatForgetFile: (path) => ipcRenderer.invoke(IPC.chatForgetFile, path),
  chatSteer: (storedId, text) => ipcRenderer.invoke(IPC.chatSteer, storedId, text),
  chatInterrupt: (storedId) => ipcRenderer.invoke(IPC.chatInterrupt, storedId),
  chatRespond: (requestId, result) => ipcRenderer.invoke(IPC.chatRespond, requestId, result),
  chatClose: (storedId) => ipcRenderer.invoke(IPC.chatClose, storedId),
  chatLearnedSkills: (storedId, profile) => ipcRenderer.invoke(IPC.chatLearnedSkills, storedId, profile),
  chatUsage: (storedId) => ipcRenderer.invoke(IPC.chatUsage, storedId),
  chatContextBreakdown: (storedId) => ipcRenderer.invoke(IPC.chatContextBreakdown, storedId),
  chatCommands: (profile, storedId) => ipcRenderer.invoke(IPC.chatCommands, profile, storedId),
  chatSlash: (storedId, command) => ipcRenderer.invoke(IPC.chatSlash, storedId, command),
  sessions: (query) => ipcRenderer.invoke(IPC.sessions, query),
  sessionsPage: (query) => ipcRenderer.invoke(IPC.sessionsPage, query),
  sessionUpdate: (id, profile, patch) => ipcRenderer.invoke(IPC.sessionUpdate, id, profile, patch),
  sessionDelete: (id, profile) => ipcRenderer.invoke(IPC.sessionDelete, id, profile),
  chatStatus: () => ipcRenderer.invoke(IPC.chatStatus),
  hsBanks: (profile) => ipcRenderer.invoke(IPC.hsBanks, profile),
  hsStats: (bank) => ipcRenderer.invoke(IPC.hsStats, bank),
  hsTimeseries: (bank, period) => ipcRenderer.invoke(IPC.hsTimeseries, bank, period),
  hsGraph: (bank, limit, minCount) => ipcRenderer.invoke(IPC.hsGraph, bank, limit, minCount),
  hsEntity: (bank, id) => ipcRenderer.invoke(IPC.hsEntity, bank, id),
  hsMemories: (bank, query) => ipcRenderer.invoke(IPC.hsMemories, bank, query),
  memInfo: () => ipcRenderer.invoke(IPC.memInfo),
  memBanks: (profile) => ipcRenderer.invoke(IPC.memBanks, profile),
  memStats: (bank) => ipcRenderer.invoke(IPC.memStats, bank),
  memTimeseries: (bank, period) => ipcRenderer.invoke(IPC.memTimeseries, bank, period),
  memGraph: (bank, limit, minCount) => ipcRenderer.invoke(IPC.memGraph, bank, limit, minCount),
  memEntity: (bank, id) => ipcRenderer.invoke(IPC.memEntity, bank, id),
  memItems: (bank, query) => ipcRenderer.invoke(IPC.memItems, bank, query),
  memDailyLog: (bank, date) => ipcRenderer.invoke(IPC.memDailyLog, bank, date),
  botAvatar: (profile) => ipcRenderer.invoke(IPC.botAvatar, profile),
  setBotAvatar: (profile, dataUrl) => ipcRenderer.invoke(IPC.setBotAvatar, profile, dataUrl),
  chatImage: (path, profile) => ipcRenderer.invoke(IPC.chatImage, path, profile),
  mediaUrl: (path) => mediaUrlOf(String(path ?? '')),
  fsList: (path, showHidden) => ipcRenderer.invoke(IPC.fsList, path, showHidden),
  fsRead: (path) => ipcRenderer.invoke(IPC.fsRead, path),
  fsPlaces: () => ipcRenderer.invoke(IPC.fsPlaces),
  searchFiles: (query) => ipcRenderer.invoke(IPC.searchFiles, query),
  revealInFinder: (path) => ipcRenderer.invoke(IPC.revealInFinder, path),
  openExternalPath: (path) => ipcRenderer.invoke(IPC.openExternalPath, path),
  copyText: (text) => ipcRenderer.invoke(IPC.copyText, text),
  onChatEvent: (cb) => subscribe<[ChatEvent]>(IPC.chatEvent, (e) => cb(e)),
  onChatRequest: (cb) => subscribe<[string, ServerRequest]>(IPC.chatRequest, (id, req) => cb(id, req)),
  onChatStatus: (cb) => subscribe<[ChatStatus]>(IPC.chatStatusChanged, (st) => cb(st)),
  adminSkills: (profile) => ipcRenderer.invoke(IPC.adminSkills, profile),
  adminSkillContent: (name, profile) => ipcRenderer.invoke(IPC.adminSkillContent, name, profile),
  adminSetSkillEnabled: (name, enabled, profile) => ipcRenderer.invoke(IPC.adminSetSkillEnabled, name, enabled, profile),
  adminSaveSkillContent: (name, content, base, profile) => ipcRenderer.invoke(IPC.adminSaveSkillContent, name, content, base, profile),
  adminMcpServers: (profile) => ipcRenderer.invoke(IPC.adminMcpServers, profile),
  adminSetMcpEnabled: (name, enabled, profile) => ipcRenderer.invoke(IPC.adminSetMcpEnabled, name, enabled, profile),
  adminMemoryEntries: (profile) => ipcRenderer.invoke(IPC.adminMemoryEntries, profile),
  adminMemoryEntry: (id, profile) => ipcRenderer.invoke(IPC.adminMemoryEntry, id, profile),
  adminSaveMemory: (id, content, profile) => ipcRenderer.invoke(IPC.adminSaveMemory, id, content, profile),
  adminDeleteMemory: (id, profile) => ipcRenderer.invoke(IPC.adminDeleteMemory, id, profile),
  adminModelInfo: (profile) => ipcRenderer.invoke(IPC.adminModelInfo, profile),
  adminModelOptions: (profile) => ipcRenderer.invoke(IPC.adminModelOptions, profile),
  adminSetModel: (provider, model, confirm, profile) => ipcRenderer.invoke(IPC.adminSetModel, provider, model, confirm, profile),
  adminSetModelEffort: (effort, profile) => ipcRenderer.invoke(IPC.adminSetModelEffort, effort, profile),
  adminProfiles: () => ipcRenderer.invoke(IPC.adminProfiles),
  adminRecentArtifactsSource: (limit, profile) => ipcRenderer.invoke(IPC.adminRecentArtifactsSource, limit, profile),
  allowlistGet: (profile) => ipcRenderer.invoke(IPC.allowlistGet, profile),
  skillArchive: (profile, name) => ipcRenderer.invoke(IPC.skillArchive, profile, name),
  skillCopy: (fromProfile, name, toProfiles, overwrite) => ipcRenderer.invoke(IPC.skillCopy, fromProfile, name, toProfiles, overwrite),
  skillOpen: (profile, name) => ipcRenderer.invoke(IPC.skillOpen, profile, name),
  usage: (days) => ipcRenderer.invoke(IPC.usage, days),
  allowlistRemove: (profile, entry) => ipcRenderer.invoke(IPC.allowlistRemove, profile, entry),
  adminSoul: (profile) => ipcRenderer.invoke(IPC.adminSoul, profile),
  adminSaveSoul: (profile, content) => ipcRenderer.invoke(IPC.adminSaveSoul, profile, content),
  adminSaveDescription: (profile, description) => ipcRenderer.invoke(IPC.adminSaveDescription, profile, description),
  adminRenameProfile: (profile, newName) => ipcRenderer.invoke(IPC.adminRenameProfile, profile, newName),
  adminToolsets: (profile) => ipcRenderer.invoke(IPC.adminToolsets, profile),
  adminSetToolset: (name, enabled, profile) => ipcRenderer.invoke(IPC.adminSetToolset, name, enabled, profile),
  adminEnvKeys: (profile) => ipcRenderer.invoke(IPC.adminEnvKeys, profile),
  adminSetEnvKey: (key, value, profile) => ipcRenderer.invoke(IPC.adminSetEnvKey, key, value, profile),
  adminDeleteEnvKey: (key, profile) => ipcRenderer.invoke(IPC.adminDeleteEnvKey, key, profile),
  vaultOverview: () => ipcRenderer.invoke(IPC.vaultOverview),
  vaultAdd: (input, profiles) => ipcRenderer.invoke(IPC.vaultAdd, input, profiles),
  vaultSetAccess: (id, profile, on, password, otp) => ipcRenderer.invoke(IPC.vaultSetAccess, id, profile, on, password, otp),
  vaultChangePassword: (id, password, otp) => ipcRenderer.invoke(IPC.vaultChangePassword, id, password, otp),
  vaultRemove: (id) => ipcRenderer.invoke(IPC.vaultRemove, id),
  cronJobs: (profile) => ipcRenderer.invoke(IPC.cronJobs, profile),
  cronRuns: (jobId, limit, profile) => ipcRenderer.invoke(IPC.cronRuns, jobId, limit, profile),
  cronCreate: (input, profile, projectId) => ipcRenderer.invoke(IPC.cronCreate, input, profile, projectId),
  cronUpdate: (id, updates, profile) => ipcRenderer.invoke(IPC.cronUpdate, id, updates, profile),
  cronPause: (id, profile) => ipcRenderer.invoke(IPC.cronPause, id, profile),
  cronResume: (id, profile) => ipcRenderer.invoke(IPC.cronResume, id, profile),
  cronTrigger: (id, profile) => ipcRenderer.invoke(IPC.cronTrigger, id, profile),
  cronCancel: (id, profile) => ipcRenderer.invoke(IPC.cronCancel, id, profile),
  cronMove: (id, to, profile) => ipcRenderer.invoke(IPC.cronMove, id, to, profile),
  cronDelete: (id, profile) => ipcRenderer.invoke(IPC.cronDelete, id, profile),
  projects: () => ipcRenderer.invoke(IPC.projects),
  projectItems: (id) => ipcRenderer.invoke(IPC.projectItems, id),
  projectCreate: (input) => ipcRenderer.invoke(IPC.projectCreate, input),
  projectUpdate: (id, patch) => ipcRenderer.invoke(IPC.projectUpdate, id, patch),
  projectRemove: (id) => ipcRenderer.invoke(IPC.projectRemove, id),
  projectLink: (ref, id) => ipcRenderer.invoke(IPC.projectLink, ref, id),
  projectLeaveOut: (item) => ipcRenderer.invoke(IPC.projectLeaveOut, item),
  projectTaskCreate: (id, input) => ipcRenderer.invoke(IPC.projectTaskCreate, id, input),
  projectFolder: (id) => ipcRenderer.invoke(IPC.projectFolder, id),
  projectTakeDoc: (id, path) => ipcRenderer.invoke(IPC.projectTakeDoc, id, path),
  projectDecide: (id, d) => ipcRenderer.invoke(IPC.projectDecide, id, d),
  projectsSetEnabled: (on) => ipcRenderer.invoke(IPC.projectsSetEnabled, on),
  projectsImportFolders: (s) => ipcRenderer.invoke(IPC.projectsImportFolders, s),
  onProjects: (cb) => subscribe<[]>(IPC.projectsChanged, () => cb()),
  dictationState: () => ipcRenderer.invoke(IPC.dictationState),
  dictationTranscribe: (pcm) => ipcRenderer.invoke(IPC.dictationTranscribe, pcm),
  dictationSetOn: (on) => ipcRenderer.invoke(IPC.dictationSetOn, on),
  dictationMaySwitch: () => ipcRenderer.invoke(IPC.dictationMaySwitch),
  onDictation: (cb) => subscribe<[DictationState]>(IPC.dictationChanged, cb),
  signOut: () => ipcRenderer.invoke(IPC.signOut),
  userName: () => ipcRenderer.invoke(IPC.userName),
  getAppPrefs: () => ipcRenderer.invoke(IPC.getAppPrefs),
  setAppPrefs: (patch) => ipcRenderer.invoke(IPC.setAppPrefs, patch),
  mobileStatus: () => ipcRenderer.invoke(IPC.mobileStatus),
  mobileSetEnabled: (on) => ipcRenderer.invoke(IPC.mobileSetEnabled, on),
  mobileSetPublic: (on) => ipcRenderer.invoke(IPC.mobileSetPublic, on),
  mobileDoorRetry: () => ipcRenderer.invoke(IPC.mobileDoorRetry),
  mobileAddressSeen: () => ipcRenderer.invoke(IPC.mobileAddressSeen),
  mobilePairStart: () => ipcRenderer.invoke(IPC.mobilePairStart),
  mobileDevices: () => ipcRenderer.invoke(IPC.mobileDevices),
  mobileRevoke: (id) => ipcRenderer.invoke(IPC.mobileRevoke, id),
  onMobileDevicesChanged: (cb) => subscribe<[]>(IPC.mobileDevicesChanged, () => cb()),
  onMobileStatus: (cb) => subscribe<[MobileStatus]>(IPC.mobileStatusChanged, cb),
  onAppsChanged: (cb) => subscribe<[]>(IPC.appsChanged, () => cb()),
  appsOpen: (slug, version) => ipcRenderer.invoke(IPC.appsOpen, slug, version),
  appsSetVersion: (slug, version) => ipcRenderer.invoke(IPC.appsSetVersion, slug, version),
  appsRemove: (slug) => ipcRenderer.invoke(IPC.appsRemove, slug),
  appsRename: (slug, title) => ipcRenderer.invoke(IPC.appsRename, slug, title),
  appsList: () => ipcRenderer.invoke(IPC.appsList),
  appTicket: (slug) => ipcRenderer.invoke(IPC.appTicket, slug),
  appsReveal: (slug) => ipcRenderer.invoke(IPC.appsReveal, slug),
  appsUninstall: (slug) => ipcRenderer.invoke(IPC.appsUninstall, slug),
  appsInstall: (slug) => ipcRenderer.invoke(IPC.appsInstall, slug),
  appsServerStatus: () => ipcRenderer.invoke(IPC.appsServerStatus),
  appsServerRetry: () => ipcRenderer.invoke(IPC.appsServerRetry),
  appsLegacyLaunchers: () => ipcRenderer.invoke(IPC.appsLegacyLaunchers),
  appsRelaunchers: () => ipcRenderer.invoke(IPC.appsRelaunchers),
  updateState: () => ipcRenderer.invoke(IPC.updateState),
  updateRestart: (force) => ipcRenderer.invoke(IPC.updateRestart, force),
  updateCheck: () => ipcRenderer.invoke(IPC.updateCheck),
  updateDownload: () => ipcRenderer.invoke(IPC.updateDownload),
  updateSetAutoDownload: (on) => ipcRenderer.invoke(IPC.updateSetAutoDownload, on),
  onUpdateState: (cb) => subscribe<[UpdateState]>(IPC.updateStateChanged, (st) => cb(st)),
  pickFolder: () => ipcRenderer.invoke(IPC.pickFolder),
  edgeState: () => ipcRenderer.invoke(IPC.edgeState),
  onEdgeState: (cb) => subscribe<[EdgeState]>(IPC.edgeStateChanged, (s) => cb(s)),
  edgeToggle: (view) => ipcRenderer.invoke(IPC.edgeToggle, view),
  edgeClose: () => ipcRenderer.invoke(IPC.edgeClose),
  edgeTabHeight: (px) => ipcRenderer.invoke(IPC.edgeTabHeight, px),
  edgeDrag: (phase) => ipcRenderer.invoke(IPC.edgeDrag, phase),
  edgeOpenInApp: (target) => ipcRenderer.invoke(IPC.edgeOpenInApp, target),
  onEdgeTarget: (cb) => onEdgeTarget(cb),
  onAppPrefs: (cb) => subscribe<[AppPrefs]>(IPC.appPrefsChanged, (p) => cb(p)),
  onLanguage: (cb) => subscribe<[Lang]>(IPC.language, (lang) => cb(lang)),
  docsAvailable: () => ipcRenderer.invoke(IPC.docsAvailable),
  docsPlaces: () => ipcRenderer.invoke(IPC.docsPlaces),
  docsList: (path, showHidden) => ipcRenderer.invoke(IPC.docsList, path, showHidden),
  docOpen: (path) => ipcRenderer.invoke(IPC.docOpen, path),
  docWrite: (path, text, baseHash) => ipcRenderer.invoke(IPC.docWrite, path, text, baseHash),
  docCreate: (dir, title) => ipcRenderer.invoke(IPC.docCreate, dir, title),
  docMkdir: (parent, name) => ipcRenderer.invoke(IPC.docMkdir, parent, name),
  docRename: (path, newName) => ipcRenderer.invoke(IPC.docRename, path, newName),
  docMove: (paths, destDir) => ipcRenderer.invoke(IPC.docMove, paths, destDir),
  docTrash: (paths) => ipcRenderer.invoke(IPC.docTrash, paths),
  docSaveImage: (docPath, bytes, name) => ipcRenderer.invoke(IPC.docSaveImage, docPath, bytes, name),
  docImage: (docPath, src) => ipcRenderer.invoke(IPC.docImage, docPath, src),
  docVersions: (path) => ipcRenderer.invoke(IPC.docVersions, path),
  docVersion: (path, id) => ipcRenderer.invoke(IPC.docVersion, path, id),
  docRestore: (path, id, baseHash) => ipcRenderer.invoke(IPC.docRestore, path, id, baseHash),
  docStash: (path, text) => ipcRenderer.invoke(IPC.docStash, path, text),
  docToolsEnabled: (profile) => ipcRenderer.invoke(IPC.docToolsEnabled, profile),
  docSetToolsEnabled: (profile, on) => ipcRenderer.invoke(IPC.docSetToolsEnabled, profile, on),
  docWatch: (path) => ipcRenderer.invoke(IPC.docWatch, path),
  docUnwatch: (path) => ipcRenderer.invoke(IPC.docUnwatch, path),
  docLinks: (path) => ipcRenderer.invoke(IPC.docLinks, path),
  docsPrefs: () => ipcRenderer.invoke(IPC.docsPrefs),
  docSetFavorite: (path, on) => ipcRenderer.invoke(IPC.docSetFavorite, path, on),
  docShare: (path, profile) => ipcRenderer.invoke(IPC.docShare, path, profile),
  docExportPdf: (path, html) => ipcRenderer.invoke(IPC.docExportPdf, path, html),
  docPdf: (path, html) => ipcRenderer.invoke(IPC.docPdf, path, html),
  onDocChanged: (cb) => subscribe<[DocChange]>(IPC.docChanged, (c) => cb(c)),
  onDocPresence: (cb) => subscribe<[DocPresence]>(IPC.docPresence, (p) => cb(p)),
  botLifecycle: () => ipcRenderer.invoke(IPC.botLifecycle),
  botPause: (name, interrupt) => ipcRenderer.invoke(IPC.botPause, name, interrupt),
  botResume: (name) => ipcRenderer.invoke(IPC.botResume, name),
  botGatewayStart: (name) => ipcRenderer.invoke(IPC.botGatewayStart, name),
  botCreate: (input) => ipcRenderer.invoke(IPC.botCreate, input),
  botDeletePreview: (name) => ipcRenderer.invoke(IPC.botDeletePreview, name),
  botDelete: (name, typedName) => ipcRenderer.invoke(IPC.botDelete, name, typedName),
  botExport: (name) => ipcRenderer.invoke(IPC.botExport, name),
  botReveal: (name) => ipcRenderer.invoke(IPC.botReveal, name),
  onBotCreateProgress: (cb) => subscribe<[CreateProgress]>(IPC.botCreateProgress, (p) => cb(p)),
  browserState: (profile) => ipcRenderer.invoke(IPC.browserState, profile),
  onBrowserChanged: (cb) => subscribe<[BrowserState]>(IPC.browserChanged, (st) => cb(st)),
  browserSetEnabled: (profile, on) => ipcRenderer.invoke(IPC.browserSetEnabled, profile, on),
  browserAttach: (profile, rect) => ipcRenderer.invoke(IPC.browserAttach, profile, rect),
  browserFreeze: (profile, on) => ipcRenderer.invoke(IPC.browserFreeze, profile, on),
  browserNavigate: (profile, url) => ipcRenderer.invoke(IPC.browserNavigate, profile, url),
  browserNav: (profile, op) => ipcRenderer.invoke(IPC.browserNav, profile, op),
  browserTab: (profile, op) => ipcRenderer.invoke(IPC.browserTab, profile, op),
  browserHold: (profile, held) => ipcRenderer.invoke(IPC.browserHold, profile, held),
  browserTypeText: (profile, text) => ipcRenderer.invoke(IPC.browserTypeText, profile, text),
  browserTakeoverAnswer: (id, answer) => ipcRenderer.invoke(IPC.browserTakeoverAnswer, id, answer),
  browserClearData: (profile) => ipcRenderer.invoke(IPC.browserClearData, profile),
  screenStatus: () => ipcRenderer.invoke(IPC.screenStatus),
  screenOpenSettings: (pane) => ipcRenderer.invoke(IPC.screenOpenSettings, pane),
  screenGetPlace: (profile) => ipcRenderer.invoke(IPC.screenGetPlace, profile),
  screenSetPlace: (profile, place) => ipcRenderer.invoke(IPC.screenSetPlace, profile, place),
  screenHold: (profile, held) => ipcRenderer.invoke(IPC.screenHold, profile, held),
  screenHoldState: () => ipcRenderer.invoke(IPC.screenHoldState),
  onScreenHoldChanged: (cb) => subscribe<[Record<string, ScreenHoldInfo>]>(IPC.screenHoldChanged, (st) => cb(st)),
  homebaseInfo: () => ipcRenderer.invoke(IPC.homebaseInfo),
  homebaseAddVps: (o) => ipcRenderer.invoke(IPC.homebaseAddVps, o),
  homebaseMove: (to, allowOverwrite) => ipcRenderer.invoke(IPC.homebaseMove, to, allowOverwrite),
  onHomebaseMoveProgress: (cb) => subscribe<[MoveProgress]>(IPC.homebaseMoveProgress, (p) => cb(p)),
  homebaseResolveConflict: (winner) => ipcRenderer.invoke(IPC.homebaseResolveConflict, winner),
  homebaseResetCorrupt: (confirm) => ipcRenderer.invoke(IPC.homebaseResetCorrupt, confirm),
  homebaseHandsStatus: () => ipcRenderer.invoke(IPC.homebaseHandsStatus),
  homebaseHandsEnable: (bots) => ipcRenderer.invoke(IPC.homebaseHandsEnable, bots),
  homebaseHandsRevoke: () => ipcRenderer.invoke(IPC.homebaseHandsRevoke),
  homebaseOpenRemoteLogin: () => ipcRenderer.invoke(IPC.homebaseOpenRemoteLogin),
  homebaseDeleteResting: () => ipcRenderer.invoke(IPC.homebaseDeleteResting),
  homebaseGuestView: (show, left) => ipcRenderer.invoke(IPC.homebaseGuestView, show, left),
  homebaseVpsClaudeStatus: () => ipcRenderer.invoke(IPC.homebaseVpsClaudeStatus),
  homebaseVpsClaudeLogin: () => ipcRenderer.invoke(IPC.homebaseVpsClaudeLogin),
  homebaseVpsClaudeCancel: () => ipcRenderer.invoke(IPC.homebaseVpsClaudeCancel),
  homebaseVpsClaudeCode: (code) => ipcRenderer.invoke(IPC.homebaseVpsClaudeCode, code),
  homebaseVpsClaudeOpen: () => ipcRenderer.invoke(IPC.homebaseVpsClaudeOpen),
  homebaseOwnVps: (op, arg) => ipcRenderer.invoke(IPC.homebaseOwnVps, op, arg),
  homebasePeerReachable: (id) => ipcRenderer.invoke(IPC.homebasePeerReachable, id),
  homebaseRebuildVps: (confirm, keep) => ipcRenderer.invoke(IPC.homebaseRebuildVps, confirm, keep),
  homebaseUpdateVps: () => ipcRenderer.invoke(IPC.homebaseUpdateVps),
  homebaseMemory: () => ipcRenderer.invoke(IPC.homebaseMemory),
  onVpsViewGo: (cb) => subscribe<[VpsViewTo]>(IPC.vpsViewGo, (to) => cb(to)),
  onHomebaseMemory: (cb) => subscribe<[MemoryHomeStatus | null]>(IPC.homebaseMemoryChanged, (s) => cb(s)),
  homebaseMemoryMove: (to, without) => ipcRenderer.invoke(IPC.homebaseMemoryMove, to, without),
  homebaseMemoryRetry: () => ipcRenderer.invoke(IPC.homebaseMemoryRetry),
  homebaseVpsUpdate: () => ipcRenderer.invoke(IPC.homebaseVpsUpdate),
  onHomebaseVpsUpdate: (cb) => subscribe<[VpsUpdateStatus]>(IPC.homebaseVpsUpdateChanged, (s) => cb(s)),
  homebaseGuestOpen: (key) => ipcRenderer.invoke(IPC.homebaseGuestOpen, key),
  othersInbox: () => ipcRenderer.invoke(IPC.othersInbox),
  onOthersInbox: (cb) => subscribe<[OtherMachine[]]>(IPC.othersInboxChanged, (m) => cb(m)),
  homebaseVpsHostKey: (host) => ipcRenderer.invoke(IPC.homebaseVpsHostKey, host),
  homebaseProbeVps: (o) => ipcRenderer.invoke(IPC.homebaseProbeVps, o),
  homebaseVpsSetup: () => ipcRenderer.invoke(IPC.homebaseVpsSetup),
  onHomebaseVpsSetup: (cb) => subscribe<[VpsSetupState]>(IPC.homebaseVpsSetupChanged, (s) => cb(s)),
  homebaseVpsSetupConfirm: (shown) => ipcRenderer.invoke(IPC.homebaseVpsSetupConfirm, shown),
  homebaseVpsSetupStart: (shown, keep, fresh) => ipcRenderer.invoke(IPC.homebaseVpsSetupStart, shown, keep, fresh),
  homebaseVpsSetupCancel: (id) => ipcRenderer.invoke(IPC.homebaseVpsSetupCancel, id),
  homebaseVpsEdge: () => ipcRenderer.invoke(IPC.homebaseVpsEdge),
  homebaseVpsPairCode: () => ipcRenderer.invoke(IPC.homebaseVpsPairCode),
  homebaseVpsDevices: () => ipcRenderer.invoke(IPC.homebaseVpsDevices),
  homebaseVpsRevoke: (id) => ipcRenderer.invoke(IPC.homebaseVpsRevoke, id),
  homebaseVpsAuthLog: (limit) => ipcRenderer.invoke(IPC.homebaseVpsAuthLog, limit),
  homebaseVpsRepair: (o) => ipcRenderer.invoke(IPC.homebaseVpsRepair, o),
  syncStatus: () => ipcRenderer.invoke(IPC.syncStatus),
  syncSetActive: (to) => ipcRenderer.invoke(IPC.syncSetActive, to),
  syncConflicts: () => ipcRenderer.invoke(IPC.syncConflicts),
  syncSettleConflict: (id, restore) => ipcRenderer.invoke(IPC.syncSettleConflict, id, restore),
  syncMcpPlaces: (profile) => ipcRenderer.invoke(IPC.syncMcpPlaces, profile),
  syncSetMcpPlace: (profile, server, macOnly) => ipcRenderer.invoke(IPC.syncSetMcpPlace, profile, server, macOnly),
  engineInfo: () => ipcRenderer.invoke(IPC.engineInfo),
  onEngineInfo: (cb) => subscribe<[EngineInfo]>(IPC.engineInfoChanged, (i) => cb(i)),
  engineInstall: (kinds) => ipcRenderer.invoke(IPC.engineInstall, kinds),
  engineInstallCancel: () => ipcRenderer.invoke(IPC.engineInstallCancel),
  onEngineProgress: (cb) => subscribe<[Progress]>(IPC.engineProgress, (p) => cb(p)),
  engineRestart: () => ipcRenderer.invoke(IPC.engineRestart),
  engineRetry: () => ipcRenderer.invoke(IPC.engineRetry),
  engineOpenLogs: () => ipcRenderer.invoke(IPC.engineOpenLogs),
  engineNotices: () => ipcRenderer.invoke(IPC.engineNotices),
  engineUpgradeRetry: () => ipcRenderer.invoke(IPC.engineUpgradeRetry),
  engineSetMemory: (backend) => ipcRenderer.invoke(IPC.engineSetMemory, backend),
  engineDeleteHindsightData: () => ipcRenderer.invoke(IPC.engineDeleteHindsightData),
  onboardingState: () => ipcRenderer.invoke(IPC.onboardingState),
  onOnboardingState: (cb) => subscribe<[OnboardingState]>(IPC.onboardingStateChanged, (st) => cb(st)),
  onboardingAdvance: (p) => ipcRenderer.invoke(IPC.onboardingAdvance, p),
  onboardingBack: () => ipcRenderer.invoke(IPC.onboardingBack),
  onboardingProviders: () => ipcRenderer.invoke(IPC.onboardingProviders),
  onboardingUseLocal: (choice) => ipcRenderer.invoke(IPC.onboardingUseLocal, choice),
  localServers: () => ipcRenderer.invoke(IPC.localServers),
  localProbe: (url, key) => ipcRenderer.invoke(IPC.localProbe, url, key),
  modelAddKey: (provider, key, profile) => ipcRenderer.invoke(IPC.modelAddKey, provider, key, profile),
  modelUseLocal: (choice, profile) => ipcRenderer.invoke(IPC.modelUseLocal, choice, profile),
  onboardingSaveKey: (provider, key) => ipcRenderer.invoke(IPC.onboardingSaveKey, provider, key),
  onboardingClaudeStatus: () => ipcRenderer.invoke(IPC.onboardingClaudeStatus),
  onboardingClaudeLogin: () => ipcRenderer.invoke(IPC.onboardingClaudeLogin),
  onboardingClaudeLoginCancel: () => ipcRenderer.invoke(IPC.onboardingClaudeLoginCancel),
  onboardingClaudeLoginUrl: () => ipcRenderer.invoke(IPC.onboardingClaudeLoginUrl),
  onboardingClaudeLoginCode: (code: string) => ipcRenderer.invoke(IPC.onboardingClaudeLoginCode, code),
  onboardingDeviceStart: (provider) => ipcRenderer.invoke(IPC.onboardingDeviceStart, provider),
  onboardingDevicePoll: (provider, sessionId) => ipcRenderer.invoke(IPC.onboardingDevicePoll, provider, sessionId),
  onboardingDeviceCancel: (sessionId) => ipcRenderer.invoke(IPC.onboardingDeviceCancel, sessionId),
  onboardingUseSubscription: (provider) => ipcRenderer.invoke(IPC.onboardingUseSubscription, provider),
  onboardingFirstTask: (text) => ipcRenderer.invoke(IPC.onboardingFirstTask, text),
  onboardingRestart: () => ipcRenderer.invoke(IPC.onboardingRestart),
  onboardingCancel: () => ipcRenderer.invoke(IPC.onboardingCancel),
  importSources: () => ipcRenderer.invoke(IPC.importSources),
  importPickFolder: () => ipcRenderer.invoke(IPC.importPickFolder),
  importScan: (s) => ipcRenderer.invoke(IPC.importScan, s),
  importHindsight: (s) => ipcRenderer.invoke(IPC.importHindsight, s),
  importStart: (c) => ipcRenderer.invoke(IPC.importStart, c),
  importCancel: () => ipcRenderer.invoke(IPC.importCancel),
  importState: () => ipcRenderer.invoke(IPC.importState),
  onImportState: (cb) => subscribe<[ImportState]>(IPC.importStateChanged, (st) => cb(st)),
  sharingAvailable: () => ipcRenderer.invoke(IPC.sharingAvailable),
  sharingGet: () => ipcRenderer.invoke(IPC.sharingGet),
  sharingSetOn: (on) => ipcRenderer.invoke(IPC.sharingSetOn, on),
  sharingSources: () => ipcRenderer.invoke(IPC.sharingSources),
  sharingPickFolder: () => ipcRenderer.invoke(IPC.sharingPickFolder),
  sharingCheckFolder: (path, share) => ipcRenderer.invoke(IPC.sharingCheckFolder, path, share),
  sharingInvite: (o) => ipcRenderer.invoke(IPC.sharingInvite, o),
  sharingInvitePublic: (o) => ipcRenderer.invoke(IPC.sharingInvitePublic, o),
  sharingCancelPrepare: () => ipcRenderer.invoke(IPC.sharingCancelPrepare),
  sharingDoorRetry: () => ipcRenderer.invoke(IPC.sharingDoorRetry),
  sharingCancelInvite: (id) => ipcRenderer.invoke(IPC.sharingCancelInvite, id),
  sharingAnswer: (request, approve) => ipcRenderer.invoke(IPC.sharingAnswer, request, approve),
  sharingAddShare: (guest, sourceProfile, rules) => ipcRenderer.invoke(IPC.sharingAddShare, guest, sourceProfile, rules),
  sharingUpdateShare: (share, rules, revision) => ipcRenderer.invoke(IPC.sharingUpdateShare, share, rules, revision),
  sharingStartShare: (share) => ipcRenderer.invoke(IPC.sharingStartShare, share),
  sharingEndShare: (share, o) => ipcRenderer.invoke(IPC.sharingEndShare, share, o),
  sharingSetGuest: (guest, o) => ipcRenderer.invoke(IPC.sharingSetGuest, guest, o),
  sharingSuspend: (guest, on) => ipcRenderer.invoke(IPC.sharingSuspend, guest, on),
  sharingRevoke: (guest, o) => ipcRenderer.invoke(IPC.sharingRevoke, guest, o),
  sharingLog: (guest, before) => ipcRenderer.invoke(IPC.sharingLog, guest, before),
  sharingMemories: (share) => ipcRenderer.invoke(IPC.sharingMemories, share),
  sharingForget: (share, id) => ipcRenderer.invoke(IPC.sharingForget, share, id),
  sharingEnded: () => ipcRenderer.invoke(IPC.sharingEnded),
  sharingPutAway: () => ipcRenderer.invoke(IPC.sharingPutAway),
  sharingKept: () => ipcRenderer.invoke(IPC.sharingKept),
  sharingDeleteKept: (profile) => ipcRenderer.invoke(IPC.sharingDeleteKept, profile),
  onSharingChanged: (cb) => subscribe<[SharingOverview]>(IPC.sharingChanged, (o) => cb(o)),
  guestConnections: () => ipcRenderer.invoke(IPC.guestConnections),
  guestJoin: (invite) => ipcRenderer.invoke(IPC.guestJoin, invite),
  guestRetry: (id) => ipcRenderer.invoke(IPC.guestRetry, id),
  guestForget: (id) => ipcRenderer.invoke(IPC.guestForget, id),
  guestDownload: (bot, path) => ipcRenderer.invoke(IPC.guestDownload, bot, path),
  guestOwnMcp: (connection) => ipcRenderer.invoke(IPC.guestOwnMcp, connection),
  guestLendMcp: (connection, server, on) => ipcRenderer.invoke(IPC.guestLendMcp, connection, server, on),
  guestForgetAlways: (connection, server, tool) => ipcRenderer.invoke(IPC.guestForgetAlways, connection, server, tool),
  guestAnswerTool: (id, answer) => ipcRenderer.invoke(IPC.guestAnswerTool, id, answer),
  onGuestChanged: (cb) => subscribe<[ConnectionView[]]>(IPC.guestChanged, (list) => cb(list)),
  onGuestToolAsk: (cb) => subscribe<[ToolQuestion]>(IPC.guestToolAsk, (q) => cb(q)),
  onGuestToolDone: (cb) => subscribe<[string]>(IPC.guestToolDone, (id) => cb(id)),
  onGuestMcpChanged: (cb) => subscribe<[]>(IPC.guestMcpChanged, () => cb())
}

contextBridge.exposeInMainWorld('nisso', nisso)
