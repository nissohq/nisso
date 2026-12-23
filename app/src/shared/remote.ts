// Which IPC channels the phone may call over the bridge, plus a JSON codec for Uint8Array args.
// Imported by main and renderer: no Node imports.

/** 'headless': only where the machine has no screen of its own (a VPS), for there its page is the only place for it. */
export type RemotePolicy = 'remote' | 'client' | 'denied' | 'headless'

/** Keyed by IPC key name (= NissoApi method name for request methods). Every key is explicit. */
export const REMOTE_POLICY: Record<string, RemotePolicy> = {
  getConn: 'remote',
  login: 'denied',
  // Stays allowed in built-in mode too (ruling, review round 1): it only restarts the app's own serve, which the phone
  // needs when the backend hangs while the owner is away; install, mode switch and the other engine controls stay Mac-only.
  restartServer: 'remote',
  inbox: 'remote',
  approve: 'remote',
  inboxReject: 'remote',
  inboxUnblock: 'remote',
  requestChanges: 'remote',
  markRead: 'remote',
  inboxSnooze: 'remote',
  inboxCloseNoAnswer: 'remote',
  inboxAnswerBlocked: 'remote',
  inboxAnswerAsk: 'remote',
  inboxRestartStuck: 'remote',
  inboxReleaseStuck: 'remote',
  inboxRunHere: 'remote',
  inboxMoveHere: 'remote',
  inboxDiscussion: 'remote',
  inboxTalk: 'remote',
  inboxSay: 'remote',
  bots: 'remote',
  botProfiles: 'remote',
  recentSessions: 'remote',
  taskDetail: 'remote',
  attachmentDataUrl: 'remote',
  boards: 'remote',
  sessionTasks: 'remote',
  stuckTasks: 'remote',
  reclaimTask: 'remote',
  resumeTask: 'remote',
  board: 'remote',
  updateTask: 'remote',
  commentTask: 'remote',
  assignees: 'remote',
  openExternal: 'client',
  paneCloseResult: 'denied',
  chatOpen: 'remote',
  chatOlder: 'remote',
  chatCreate: 'remote',
  chatSubmit: 'remote',
  chatUpload: 'remote',
  // Not calls of the bridge: the phone sends its file to `/api/upload`. On the Mac they take a path of this machine.
  chatUploadFile: 'client',
  chatForgetFile: 'client',
  chatSteer: 'remote',
  dictationState: 'remote',
  dictationTranscribe: 'remote',
  // Answered by the bridge itself: it alone knows whether it takes the switch.
  dictationMaySwitch: 'remote',
  // Each machine's own switch: the Mac's is pressed on the Mac, whatever is paired with it.
  dictationSetOn: 'headless',
  chatInterrupt: 'remote',
  chatRespond: 'remote',
  chatClose: 'remote',
  chatUsage: 'remote',
  chatLearnedSkills: 'remote',
  chatContextBreakdown: 'remote',
  chatCommands: 'remote',
  chatSlash: 'remote',
  sessions: 'remote',
  sessionsPage: 'remote',
  sessionUpdate: 'remote',
  sessionDelete: 'remote',
  chatStatus: 'remote',
  chatImage: 'remote',
  botAvatar: 'remote',
  hsBanks: 'remote',
  hsStats: 'remote',
  hsTimeseries: 'remote',
  hsGraph: 'remote',
  hsEntity: 'remote',
  hsMemories: 'remote',
  memInfo: 'remote',
  memBanks: 'remote',
  memStats: 'remote',
  memTimeseries: 'remote',
  memGraph: 'remote',
  memEntity: 'remote',
  memItems: 'remote',
  memDailyLog: 'remote',
  setBotAvatar: 'remote',
  fsList: 'remote',
  fsRead: 'remote',
  fsPlaces: 'remote',
  searchFiles: 'denied',
  revealInFinder: 'denied',
  openExternalPath: 'denied',
  copyText: 'client',
  adminSkills: 'remote',
  adminSkillContent: 'remote',
  adminSetSkillEnabled: 'remote',
  adminSaveSkillContent: 'remote',
  adminMcpServers: 'remote',
  adminSetMcpEnabled: 'remote',
  adminMemoryEntries: 'remote',
  adminMemoryEntry: 'remote',
  adminSaveMemory: 'remote',
  adminDeleteMemory: 'remote',
  adminModelInfo: 'remote',
  adminModelOptions: 'remote',
  adminSetModel: 'remote',
  adminSetModelEffort: 'remote',
  adminProfiles: 'remote',
  adminRecentArtifactsSource: 'remote',
  adminSoul: 'remote',
  adminSaveSoul: 'remote',
  adminSaveDescription: 'remote',
  adminRenameProfile: 'remote',
  adminToolsets: 'remote',
  adminSetToolset: 'remote',
  adminEnvKeys: 'remote',
  adminSetEnvKey: 'denied',
  adminDeleteEnvKey: 'denied',
  allowlistGet: 'remote',
  allowlistRemove: 'remote',
  usage: 'remote',
  skillArchive: 'denied',
  skillCopy: 'denied',
  skillOpen: 'denied',
  vaultOverview: 'remote',
  vaultAdd: 'denied',
  vaultSetAccess: 'denied',
  vaultChangePassword: 'denied',
  vaultRemove: 'denied',
  cronJobs: 'remote',
  cronRuns: 'remote',
  cronCreate: 'remote',
  cronUpdate: 'remote',
  cronPause: 'remote',
  cronResume: 'remote',
  cronTrigger: 'remote',
  cronCancel: 'remote',
  cronMove: 'remote',
  cronDelete: 'remote',
  // The bridge takes the apps' urls out of projectItems: they open on the Mac only.
  projects: 'remote',
  projectItems: 'remote',
  projectCreate: 'remote',
  projectUpdate: 'remote',
  projectRemove: 'remote',
  projectLink: 'remote',
  // Only the list of what was left out changes, not the document or item.
  projectLeaveOut: 'remote',
  projectTaskCreate: 'remote',
  projectDecide: 'remote',
  projectsSetEnabled: 'remote',
  // The folders are kept in the window of this computer.
  projectsImportFolders: 'denied',
  // Documents are written on the Mac only.
  projectFolder: 'denied',
  projectTakeDoc: 'denied',
  signOut: 'denied',
  presence: 'denied',
  presenceAck: 'denied',
  userName: 'denied',
  getAppPrefs: 'remote',
  setAppPrefs: 'remote',
  mobileStatus: 'denied',
  mobileSetEnabled: 'denied',
  // A phone must not open a public address of this machine, nor close the one it came in by.
  mobileSetPublic: 'denied',
  mobileDoorRetry: 'denied',
  mobileAddressSeen: 'denied',
  mobilePairStart: 'denied',
  mobileDevices: 'denied',
  mobileRevoke: 'denied',
  appsOpen: 'denied',
  appsSetVersion: 'denied',
  appsRemove: 'denied',
  appsRename: 'denied',
  // The list is for the phone, but without addresses: the server rewrites every url to null.
  appsList: 'remote',
  // Answered by the bridge itself: a ticket for one app, tied to the phone (its device, mobile/appTickets.ts).
  appTicket: 'remote',
  appsReveal: 'denied',
  appsUninstall: 'denied',
  appsInstall: 'denied',
  appsServerStatus: 'denied',
  appsServerRetry: 'denied',
  appsLegacyLaunchers: 'denied',
  appsRelaunchers: 'denied',
  updateState: 'denied',
  updateRestart: 'denied',
  updateCheck: 'denied',
  updateDownload: 'denied',
  updateSetAutoDownload: 'denied',
  pickFolder: 'denied',
  // Documents (owner, 2026-12-17: editing on the phone): the phone opens, writes and arranges documents as the Mac does,
  // every write through the same docsHandlers with the strict base hash. Watches are counted per device by the bridge.
  // Which bots may use documents stays on the Mac; so does the save dialog (the phone asks for the PDF's bytes: docPdf).
  // Asked first: a VPS answers no (its document service is the Mac's, see core/remote-handlers.ts MAC_ONLY_REMOTE).
  docsAvailable: 'remote',
  docsPlaces: 'remote',
  docsList: 'remote',
  docsPrefs: 'remote',
  docOpen: 'remote',
  docWrite: 'remote',
  docCreate: 'remote',
  docMkdir: 'remote',
  docRename: 'remote',
  docMove: 'remote',
  docTrash: 'remote',
  docSaveImage: 'remote',
  docImage: 'remote',
  docVersions: 'remote',
  docVersion: 'remote',
  docRestore: 'remote',
  docStash: 'remote',
  docToolsEnabled: 'denied',
  docSetToolsEnabled: 'denied',
  docWatch: 'remote',
  docUnwatch: 'remote',
  docLinks: 'remote',
  docSetFavorite: 'remote',
  docShare: 'remote',
  docExportPdf: 'denied',
  docPdf: 'remote',
  docChanged: 'denied',
  docPresence: 'denied',
  // Round 24 bot lifecycle: the phone may read the pause/gateway state, every write stays on the Mac.
  botLifecycle: 'remote',
  botPause: 'denied',
  botResume: 'denied',
  botGatewayStart: 'denied',
  botCreate: 'denied',
  botDeletePreview: 'denied',
  botDelete: 'denied',
  botExport: 'denied',
  botReveal: 'denied',
  // Browser and screen: Mac-only, nothing reaches the phone (browserChanged is a window-only push).
  browserState: 'denied',
  browserChanged: 'denied',
  browserSetEnabled: 'denied',
  browserAttach: 'denied',
  browserFreeze: 'denied',
  browserNavigate: 'denied',
  browserNav: 'denied',
  browserTab: 'denied',
  browserHold: 'denied',
  browserTypeText: 'denied',
  browserTakeoverAnswer: 'denied',
  browserClearData: 'denied',
  screenStatus: 'denied',
  screenOpenSettings: 'denied',
  screenGetPlace: 'denied',
  screenSetPlace: 'denied',
  screenHold: 'denied',
  screenHoldState: 'denied',
  // Engine control is Mac-only: the phone may read the engine state, never install, restart or switch it.
  engineInfo: 'remote',
  engineInstall: 'denied',
  engineInstallCancel: 'denied',
  engineRestart: 'denied',
  engineRetry: 'denied',
  engineOpenLogs: 'denied',
  engineNotices: 'denied',
  engineUpgradeRetry: 'denied',
  engineSetMemory: 'denied',
  engineDeleteHindsightData: 'denied',
  // 30: the home, the move and the Mac's hands are Mac-only.
  homebaseInfo: 'denied',
  homebaseAddVps: 'denied',
  homebaseMove: 'denied',
  homebaseResolveConflict: 'denied',
  homebaseResetCorrupt: 'denied',
  homebaseHandsStatus: 'denied',
  homebaseHandsEnable: 'denied',
  homebaseHandsRevoke: 'denied',
  homebaseOpenRemoteLogin: 'denied',
  homebaseDeleteResting: 'denied',
  homebaseGuestView: 'denied',
  homebaseVpsClaudeStatus: 'denied',
  homebaseVpsClaudeLogin: 'denied',
  homebaseVpsClaudeCancel: 'denied',
  homebaseVpsClaudeCode: 'denied',
  homebaseVpsClaudeOpen: 'denied',
  homebaseOwnVps: 'denied',
  homebasePeerReachable: 'denied',
  homebaseRebuildVps: 'denied',
  homebaseUpdateVps: 'denied',
  homebaseMemory: 'denied',
  homebaseMemoryMove: 'denied',
  homebaseMemoryRetry: 'denied',
  homebaseVpsUpdate: 'denied',
  homebaseGuestOpen: 'denied',
  // Each machine tells its own; who shows several asks each (the phone, the Mac's window).
  othersInbox: 'denied',
  homebaseVpsHostKey: 'denied',
  homebaseProbeVps: 'denied',
  // Set up by chatting: the owner's two presses exist only in this Mac's window.
  homebaseVpsSetup: 'denied',
  homebaseVpsSetupConfirm: 'denied',
  homebaseVpsSetupStart: 'denied',
  homebaseVpsSetupCancel: 'denied',
  homebaseVpsEdge: 'denied',
  homebaseVpsPairCode: 'denied',
  homebaseVpsDevices: 'denied',
  homebaseVpsRevoke: 'denied',
  homebaseVpsAuthLog: 'denied',
  homebaseVpsRepair: 'denied',
  // Owner decision 2026-12-12: the phone and the VPS's own web UI may see and change the selected machine (where the
  // bots run); every bot goes through the hub's numbered handover either way.
  syncStatus: 'remote',
  syncSetActive: 'remote',
  // §5.6 and §9: the conflicts and the Mac-only MCP placements are the same hub rows from either machine's screens.
  syncConflicts: 'remote',
  syncSettleConflict: 'remote',
  syncMcpPlaces: 'remote',
  syncSetMcpPlace: 'remote',
  // The first-run wizard is Mac-only (it handles API keys and the engine mode).
  onboardingState: 'denied',
  onboardingAdvance: 'denied',
  onboardingBack: 'denied',
  onboardingProviders: 'denied',
  onboardingSaveKey: 'denied',
  onboardingUseLocal: 'denied',
  localServers: 'denied',
  localProbe: 'denied',
  modelAddKey: 'denied',
  modelUseLocal: 'denied',
  onboardingClaudeStatus: 'denied',
  onboardingClaudeLogin: 'denied',
  onboardingClaudeLoginCancel: 'denied',
  onboardingClaudeLoginUrl: 'denied',
  onboardingClaudeLoginCode: 'denied',
  onboardingDeviceStart: 'denied',
  onboardingDevicePoll: 'denied',
  onboardingDeviceCancel: 'denied',
  onboardingUseSubscription: 'denied',
  onboardingFirstTask: 'denied',
  onboardingRestart: 'denied',
  onboardingCancel: 'denied',
  // Bringing things over reads another install on this Mac.
  importSources: 'denied',
  importPickFolder: 'denied',
  importScan: 'denied',
  importHindsight: 'denied',
  importStart: 'denied',
  importCancel: 'denied',
  importState: 'denied',
  // Lending bots and using lent ones are Mac-only.
  sharingAvailable: 'denied',
  sharingGet: 'denied',
  sharingSetOn: 'denied',
  sharingSources: 'denied',
  sharingPickFolder: 'denied',
  sharingCheckFolder: 'denied',
  sharingInvite: 'denied',
  sharingInvitePublic: 'denied',
  sharingCancelPrepare: 'denied',
  sharingDoorRetry: 'denied',
  sharingCancelInvite: 'denied',
  sharingAnswer: 'denied',
  sharingAddShare: 'denied',
  sharingUpdateShare: 'denied',
  sharingStartShare: 'denied',
  sharingEndShare: 'denied',
  sharingSetGuest: 'denied',
  sharingSuspend: 'denied',
  sharingRevoke: 'denied',
  sharingLog: 'denied',
  sharingMemories: 'denied',
  sharingForget: 'denied',
  sharingEnded: 'denied',
  sharingPutAway: 'denied',
  sharingKept: 'denied',
  sharingDeleteKept: 'denied',
  guestConnections: 'denied',
  guestJoin: 'denied',
  guestRetry: 'denied',
  guestForget: 'denied',
  guestDownload: 'denied',
  guestOwnMcp: 'denied',
  guestLendMcp: 'denied',
  guestForgetAlways: 'denied',
  guestAnswerTool: 'denied',
  screenHoldChanged: 'denied',
  edgeState: 'denied',
  edgeToggle: 'denied',
  edgeClose: 'denied',
  edgeTabHeight: 'denied',
  edgeDrag: 'denied',
  edgeOpenInApp: 'denied'
}

/**
 * What the Mac app's own view of a VPS may call there besides a phone's calls: there the owner sees the whole Nisso, as
 * on the Mac, and that machine has no window of its own to do these in. Only a headless server takes them, and only from
 * a view that the paired Mac let in (`Device.desk`, main/mobile/devices.ts); a phone never.
 */
export const DESK_RPCS: ReadonlySet<string> = new Set([
  'userName',
  // The models: every sign-in, key and own server that the Mac's app takes.
  'onboardingProviders',
  'modelAddKey',
  'modelUseLocal',
  'localServers',
  'localProbe',
  'onboardingClaudeStatus',
  'onboardingClaudeLogin',
  'onboardingClaudeLoginCancel',
  'onboardingClaudeLoginUrl',
  'onboardingClaudeLoginCode',
  'onboardingDeviceStart',
  'onboardingDevicePoll',
  'onboardingDeviceCancel',
  'onboardingUseSubscription',
  'adminSetEnvKey',
  'adminDeleteEnvKey',
  'botPause',
  'botResume',
  'botGatewayStart',
  'botCreate',
  'botDeletePreview',
  'botDelete',
  'skillArchive',
  'skillCopy',
  'vaultAdd',
  'vaultSetAccess',
  'vaultChangePassword',
  'vaultRemove',
  'projectFolder',
  'projectTakeDoc',
  'projectsImportFolders',
  'docToolsEnabled',
  'docSetToolsEnabled',
  'searchFiles',
  'appsRename',
  'appsRemove',
  'appsSetVersion',
  'appsServerStatus',
  'appsServerRetry'
])

/** Pushes for that view only: subscribe method -> IPC key. */
export const DESK_PUSH_CHANNELS: Record<string, string> = {
  onBotCreateProgress: 'botCreateProgress',
  onAppPrefs: 'appPrefsChanged',
  onAppsChanged: 'appsChanged'
}

/** How long its calls that wait for something (a program, a sign-in, a model being loaded) may take. */
export const DESK_SLOW_MS: Record<string, number> = {
  modelAddKey: 60_000,
  modelUseLocal: 15 * 60_000,
  localProbe: 60_000,
  onboardingClaudeStatus: 60_000,
  onboardingClaudeLogin: 16 * 60_000,
  onboardingDevicePoll: 45_000,
  onboardingUseSubscription: 60_000,
  botCreate: 5 * 60_000,
  botDelete: 2 * 60_000,
  botPause: 2 * 60_000,
  botResume: 2 * 60_000,
  vaultAdd: 2 * 60_000,
  vaultSetAccess: 2 * 60_000,
  vaultChangePassword: 2 * 60_000
}

/** NissoApi subscribe method -> IPC key of the pushed channel. */
export const PUSH_CHANNELS: Record<string, string> = {
  onConn: 'conn',
  onInbox: 'inboxChanged',
  onBoardChanged: 'boardChanged',
  onChatEvent: 'chatEvent',
  onChatRequest: 'chatRequest',
  onChatStatus: 'chatStatusChanged',
  onLanguage: 'language',
  onProjects: 'projectsChanged',
  onDictation: 'dictationChanged',
  // Only to the devices that watch that path (the bridge filters them).
  onDocChanged: 'docChanged',
  onDocPresence: 'docPresence'
}

/** Window-only pushes: the mobile client implements these itself (no-ops or hash routes). */
export const LOCAL_ONLY_PUSH = ['onOpenItem', 'onOpenHome', 'onPresence', 'onPaneCloseRequest', 'onMobileDevicesChanged', 'onMobileStatus', 'onAppsChanged']
LOCAL_ONLY_PUSH.push('onBotCreateProgress', 'onBrowserChanged', 'onScreenHoldChanged')
LOCAL_ONLY_PUSH.push('onEngineInfo', 'onEngineProgress')
LOCAL_ONLY_PUSH.push('onOnboardingState')
LOCAL_ONLY_PUSH.push('onImportState', 'onOpenImport')
LOCAL_ONLY_PUSH.push('onUpdateState', 'onAppPrefs', 'onEdgeState', 'onEdgeTarget')
LOCAL_ONLY_PUSH.push('onHomebaseMoveProgress', 'onHomebaseVpsSetup', 'onHomebaseMemory', 'onVpsViewGo', 'onHomebaseVpsUpdate', 'onOthersInbox')
LOCAL_ONLY_PUSH.push('onSharingChanged', 'onGuestChanged', 'onGuestToolAsk', 'onGuestToolDone', 'onGuestMcpChanged')

/** Calls that carry a lot or work long: up to 25 MB over a phone link (a file, a document's photo, a PDF), a conversation that the engine opens first. Dictation has a limit of its own (`transcribeLimitMs`). */
export const SLOW_RPCS = new Set(['chatUpload', 'inboxTalk', 'inboxSay', 'inboxAnswerAsk', 'docSaveImage', 'docPdf'])
export const SLOW_RPC_TIMEOUT_MS = 120_000
/** How long the engine may take to copy one file of a message: 2 GB on a slow disk. */
export const ATTACH_TIMEOUT_MS = 600_000
/** The calls that take files along, as their third argument. */
export const WITH_FILES = new Set(['chatSubmit', 'inboxSay'])
/** More than anybody attaches; the number comes from outside, and a timer has its limit. */
const MAX_WAIT_FILES = 50
/** How long such a call may take; null when it is none, or has no files. Opening the conversation and the rest get three minutes. */
export function filesLimitMs(name: string, args: unknown): number | null {
  const files = WITH_FILES.has(name) && Array.isArray(args) ? args[2] : null
  if (!Array.isArray(files) || !files.length) return null
  return 180_000 + Math.min(files.length, MAX_WAIT_FILES) * (ATTACH_TIMEOUT_MS + 30_000)
}

/** `headless`: the machine that is asked has no screen of its own; `desk`: it is asked by the Mac app's own view of it. */
export function isRemoteChannel(key: string, headless = false, desk = false): boolean {
  if (!Object.prototype.hasOwnProperty.call(REMOTE_POLICY, key)) return false
  return REMOTE_POLICY[key] === 'remote' || (headless && REMOTE_POLICY[key] === 'headless') || (headless && desk && DESK_RPCS.has(key))
}

function toBase64(bytes: Uint8Array): string {
  let s = ''
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(s)
}

function fromBase64(b64: string): Uint8Array {
  const s = atob(b64)
  const out = new Uint8Array(s.length)
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i)
  return out
}

/** Uint8Array -> `{ $bytes: base64 }`, recursively, so args survive JSON. */
export function encodeArgs(v: unknown): unknown {
  if (v instanceof Uint8Array) return { $bytes: toBase64(v) }
  if (Array.isArray(v)) return v.map(encodeArgs)
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, encodeArgs(x)]))
  return v
}

export function decodeArgs(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(decodeArgs)
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>
    const keys = Object.keys(o)
    if (keys.length === 1 && keys[0] === '$bytes' && typeof o.$bytes === 'string') return fromBase64(o.$bytes)
    return Object.fromEntries(Object.entries(o).map(([k, x]) => [k, decodeArgs(x)]))
  }
  return v
}
