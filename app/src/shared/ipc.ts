import type { VpsViewTo } from './vps-view'
import type { OtherMachine } from './machines-inbox'
import type { OwnVpsOp } from './own-vps'
import type { EdgeState, EdgeTarget, EdgeView } from './edge'
import type { UpdateState } from './updates'
import type { MobileDevice, MobilePairing, MobileStatus } from './mobile'
import type { HsBank, HsBucket, HsEntity, HsGraph, HsMemoryPage, HsStats } from './hindsight'
import type { CronJob, CronJobInput, CronJobUpdates, CronRun } from './cron'
import type {
  AdminProfile,
  AdminSkill,
  BotUsage,
  EnvKey,
  ProfileSoul,
  Toolset,
  AppPrefs,
  AppPrefsPatch,
  ArtifactSource,
  McpServer,
  MemoryDetail,
  MemoryEntry,
  ModelInfo,
  ModelOptions,
  SetModelResult,
  SkillContent
} from './admin'
import type { ChatEvent, ChatStatus, ChatUsage, ContextBreakdownData, OlderPage, OpenedSession, ServerRequest, SessionListItem, SessionPatch, SessionSkill, SessionsPage, SessionsQuery, SlashCommandInfo, SlashResult } from './chat'
import type { BoardInfo, BoardView, BotName, BotStatus, SessionRow, SessionTask, StuckTask, TaskDetail, TaskInfo, TaskPatch } from './home'
import type { DirEntry, FileContent, Place } from './files'
import type { DocChange, DocFile, DocLinks, DocListing, DocPresence, DocsPrefs, DocVersion, DocWriteResult } from './docs'
import type { InboxItem } from './inbox'
import type { MemBank, MemBucket, MemDailyLog, MemEntity, MemGraph, MemItemsQuery, MemPage, MemStats, MemViewInfo } from './memory-view'
import type { EngineInfo, EngineMode, EnginePackKind, MemoryBackend, Progress } from './engine'
import type { AddVpsInput, HandsStatus, HomebaseInfo, MemoryHomeStatus, VpsProbeResult, VpsHostKey, VpsEdgeInfo, VpsPairingCode, VpsDevice, VpsAuthLogEntry, VpsRepairInput, VpsUpdateStatus, VpsSetupShown, VpsSetupState, VpsAddressResult } from './homebase'
import type { MoveProgress } from './move'
import type { ImportAgent, ImportChoice, ImportHindsight, ImportSource, ImportState } from './importer'
import type { AdvancePayload, AdvanceResult, ClaudeStatus, DeviceCodeStart, DeviceCodeStatus, OnboardingState, ProviderChoices, LocalModelChoice, LocalServer } from './onboarding'
import type { BrowserNavOp, BrowserRect, BrowserState, BrowserTabOp, TakeoverAnswer } from './browser'
import type { CuaStatus, ScreenHoldInfo, ScreenSettingsPane, WorkPlace } from './screen'
import type { BotLifecycle, CreateBotInput, CreateBotResult, CreateProgress, DeleteBotPreview, DeleteBotResult, PauseOutcome } from './bots'
import type { PublishedAppView } from './apps'
import type { FolderState, ItemRef, LeftItem, Project, ProjectDecision, ProjectInput, ProjectItems, ProjectPatch, ProjectProposal, ProjectsState, ProjectTaskInput } from './projects'
import type { DictationState } from './dictation'
import type { VaultKey, VaultLoginInput, VaultSource } from './vault'
import type { Lang } from './i18n/lang'
import type { SharingHostApi, SharingOverview } from './sharing-host'
import type { ConnectionView, SharingGuestApi, ToolQuestion } from './sharing-guest'

export type AuthState = 'signed-out' | 'signed-in' | 'refreshing'

/** Notification feed health (kanban boards); absent while signed out. */
export type FeedHealth = 'live' | 'connecting' | 'down'

export type ConnState = { server: 'up' | 'down'; auth: AuthState; version?: string; feed?: FeedHealth }

// The shape of `window.nisso`.
/** unix s; `since` = last seen before this focus. */
export interface PresenceInfo { at: number; returned: boolean; since: number | null }

export interface UploadOpts {
  /** From 0 to 1; nothing for a file that is there at once. It goes back to 0 when the machine has to be sent all of it again. */
  onProgress(share: number): void
  /** Gets, at once, what ends the upload; it then rejects. Not an AbortSignal: one has no methods left behind the preload. */
  onStop(stop: () => void): void
}

export interface NissoApi extends SharingHostApi, SharingGuestApi {
  getConn(): Promise<ConnState>
  onConn(cb: (state: ConnState) => void): () => void
  login(): Promise<void>
  restartServer(): Promise<void>
  /** `null` = unknown (startup failed, fallback handlers): not an empty inbox. */
  inbox(): Promise<InboxItem[] | null>
  onInbox(cb: (items: InboxItem[]) => void): () => void
  approve(key: string, note?: string): Promise<void>
  /** Note as a comment, then the task goes back to `blocked` with a fixed reason. */
  inboxReject(key: string, note: string): Promise<void>
  /** Comment, then the blocked task goes back to `ready` (e.g. after a missing key was added). */
  inboxUnblock(key: string, comment: string): Promise<void>
  requestChanges(key: string, text: string): Promise<void>
  markRead(key: string): Promise<void>
  /** Hide a to-do until `until` (unix seconds) or until its next real change. */
  inboxSnooze(key: string, until: number | 'activity'): Promise<void>
  /** Close a question / chat approval without an answer (the bot is told). `seen`: as in `inboxAnswerAsk`, for a question only. */
  inboxCloseNoAnswer(key: string, seen?: string): Promise<void>
  /** Answer a blocked task: comment, then the task goes back to `ready`. */
  inboxAnswerBlocked(key: string, text: string): Promise<void>
  inboxRestartStuck(key: string): Promise<void>
  inboxReleaseStuck(key: string): Promise<void>
  /** A missed run (`cronMissed`): run the job once on this machine; it stays on its home. */
  inboxRunHere(key: string): Promise<void>
  /** A missed run: the job moves to this machine. */
  inboxMoveHere(key: string): Promise<void>
  /** Answer an `ask` item (a bot's question): delivered as a kanban comment, or into the conversation that asked (else kept for `get_owner_answer`).
   * `seen` (`questionId`): the question that the owner saw; refused when another one has its key by now. Older clients send none. */
  inboxAnswerAsk(key: string, text: string, seen?: string): Promise<void>
  /** The seeded discussion session for a task/goal item (created on first use), or a chat approval's own session. */
  inboxDiscussion(key: string): Promise<{ storedId: string; profile: string }>
  /** The conversation that an open question is talked over in; null: there is none yet. Creates nothing. */
  inboxTalk(key: string): Promise<{ storedId: string; profile: string } | null>
  /** The owner writes about an open question, which decides nothing by itself. Where it went: a new conversation when there was none to write in. `seen`: as above. */
  inboxSay(key: string, text: string, attachments?: string[], seen?: string): Promise<{ storedId: string; profile: string }>
  bots(): Promise<BotStatus[]>
  /** Names only (one dashboard request): fills pickers before the slower bots() status list. */
  botProfiles(): Promise<BotName[]>
  recentSessions(limit?: number): Promise<SessionRow[]>
  taskDetail(board: string, taskId: string): Promise<TaskDetail>
  attachmentDataUrl(board: string, attachmentId: number): Promise<string>
  boards(): Promise<BoardInfo[]>
  /** Kanban tasks created/assigned in this chat session (`session_id` match, all boards). */
  sessionTasks(sessionId: string, profile: string): Promise<SessionTask[]>
  /** Kanban tasks with an active diagnostic (stuck run, repeated failures, long block…), all boards. */
  stuckTasks(): Promise<StuckTask[]>
  /** Frees a dead worker's claim on a running task. */
  reclaimTask(board: string, taskId: string): Promise<void>
  /** Optional comment, then status `ready` (the task is picked up again). */
  resumeTask(board: string, taskId: string, comment?: string): Promise<void>
  board(slug: string): Promise<BoardView>
  /** Edits a kanban task (status/title/body/assignee/priority). The engine refusals come back as the error message. */
  updateTask(board: string, taskId: string, patch: TaskPatch): Promise<TaskInfo>
  /** Adds a comment to a kanban task (author: the owner). */
  commentTask(board: string, taskId: string, text: string): Promise<void>
  /** Assignee names known on a board. */
  assignees(board: string): Promise<string[]>
  /** Main reports that a board's tasks changed (feed events, debounced). Returns unsubscribe. */
  onBoardChanged(cb: (slug: string) => void): () => void
  openExternal(url: string): Promise<void>
  /** Main asks to show an inbox item (notification/tray click). Returns unsubscribe. */
  onOpenItem(cb: (key: string) => void): () => void
  /** Main asks to show Home without a specific item (summary notification). Returns unsubscribe. */
  onOpenHome(cb: () => void): () => void
  /** Latest window-focus measurement from main (null before the first focus). */
  presence(): Promise<PresenceInfo | null>
  /** The brief has shown the return with this `at`: main stops handing it out. */
  presenceAck(at: number): Promise<void>
  onPresence(cb: (p: PresenceInfo) => void): () => void
  // ---- chat (stored session ids only) ----
  // Renderer contract:
  // - Subscribe to onChatEvent / onChatRequest BEFORE calling chatOpen, so no event or request
  //   between the resume and the subscription is lost.
  // - Dedupe server requests by `id`: the same request can arrive again (chatOpen's `pending`, a
  //   reconnect re-listing it). Drop a request card on a 'request.cancel' event with that id.
  // - When onChatStatus goes back to 'live' after 'off' (signed out / back in), main has forgotten
  //   every session: call chatOpen again for the sessions still on screen. A 'resync' event means
  //   reload that session's transcript.
  // - A main-frame reload/navigation or a renderer crash closes every session on the main side.
  chatOpen(storedId: string, profile: string): Promise<OpenedSession>
  /** The next 200 rows before `offset` rows (counted from the newest). */
  chatOlder(storedId: string, offset: number): Promise<OlderPage>
  /** `projectId`: the project it is made in; an unknown or archived one means none. */
  chatCreate(profile: string, title?: string, model?: string, cwd?: string, projectId?: string): Promise<OpenedSession>
  /** `{status:'readonly'}` when the session runs elsewhere (a 'readonly' chat event follows). */
  chatSubmit(storedId: string, text: string, attachments?: string[]): Promise<{ status: string }>
  /** Stage a picked file on the host; resolves to the host path to send as an attachment. */
  chatUpload(bytes: Uint8Array, filename: string, profile: string): Promise<{ path: string; size: number }>
  /** The same for a file of up to 2 GB that is never in memory whole: copied on this Mac, sent in pieces from a phone. */
  chatUploadFile(file: File, profile: string, o: UploadOpts): Promise<{ path: string; size: number }>
  /** Deletes a file that was staged and is not sent after all. */
  chatForgetFile(path: string): Promise<void>
  /** Mid-turn message into the running turn. `{status:'rejected'}`: no turn runs, send it with chatSubmit. */
  chatSteer(storedId: string, text: string): Promise<{ status: string }>
  /** `{status:'not_interrupted'}` when no turn was running. */
  chatInterrupt(storedId: string): Promise<{ status: string }>
  chatRespond(requestId: string, result: object): Promise<void>
  chatClose(storedId: string): Promise<void>
  /** Context occupancy + token totals of an open session. */
  chatUsage(storedId: string): Promise<ChatUsage>
  /** Skills the engine's background review changed after a turn of this conversation. */
  chatLearnedSkills(storedId: string, profile: string): Promise<SessionSkill[]>
  /** What fills the context of an open session, by category. */
  chatContextBreakdown(storedId: string): Promise<ContextBreakdownData>
  /** The slash commands (built-ins + skills) available for a profile / open session. */
  chatCommands(profile: string, storedId?: string): Promise<SlashCommandInfo[]>
  /** Runs `/name arg` in an open session. */
  chatSlash(storedId: string, command: string): Promise<SlashResult>
  sessions(query: SessionsQuery): Promise<SessionListItem[]>
  /** The session list plus what the read found (`starting`: the engine is still starting; `busy`: try again). */
  sessionsPage(query: SessionsQuery): Promise<SessionsPage>
  /** Rename and/or pin a stored session. */
  sessionUpdate(id: string, profile: string, patch: SessionPatch): Promise<void>
  /** Deletes a stored session for good. */
  sessionDelete(id: string, profile: string): Promise<void>
  /** Current chat connection state (for a renderer that subscribes late). */
  chatStatus(): Promise<ChatStatus>
  /** A tool result's `image_path` as an image data URL (`/api/fs/read-data-url`). */
  chatImage(path: string, profile?: string): Promise<string>
  /** Desktop only: the `nisso-media:` URL of a local image/video/audio file (main serves it). Absent on the phone. */
  mediaUrl?(path: string): string
  /** Hindsight memory (read-only). `profile` picks the bank the profile writes to as the default. */
  hsBanks(profile: string): Promise<{ banks: HsBank[]; defaultBank: string | null }>
  hsStats(bank: string): Promise<HsStats>
  hsTimeseries(bank: string, period: string): Promise<HsBucket[]>
  hsGraph(bank: string, limit: number, minCount: number): Promise<HsGraph>
  hsEntity(bank: string, id: string): Promise<HsEntity>
  hsMemories(bank: string, query: { type?: string; q?: string; entityId?: string; limit?: number; offset?: number }): Promise<HsMemoryPage>
  /** The memory view of the active backend (read-only): Nisso memory or Hindsight for the built-in engine, Hindsight
   * for the external one; `kind: null` when the built-in engine runs without memory. The hs* calls stay Hindsight. */
  memInfo(): Promise<MemViewInfo>
  memBanks(profile: string): Promise<{ banks: MemBank[]; defaultBank: string | null }>
  memStats(bank: string): Promise<MemStats>
  memTimeseries(bank: string, period: string): Promise<MemBucket[]>
  memGraph(bank: string, limit: number, minCount: number): Promise<MemGraph>
  memEntity(bank: string, id: string): Promise<MemEntity>
  memItems(bank: string, query: MemItemsQuery): Promise<MemPage>
  /** Nisso memory's daily log: the dates that have one, and the entries (plus the digest) of `date` or the latest. */
  memDailyLog(bank: string, date: string | null): Promise<{ dates: string[]; log: MemDailyLog | null }>
  /** The bot's avatar as a data URL, null when it has none. */
  botAvatar(profile: string): Promise<string | null>
  /** Set (PNG/JPEG/WebP data URL) or remove (null) the bot's avatar. */
  setBotAvatar(profile: string, dataUrl: string | null): Promise<void>
  // ---- files (read-only) ----
  fsList(path: string, showHidden: boolean): Promise<{ entries: DirEntry[]; error?: string; truncated?: boolean }>
  fsRead(path: string): Promise<FileContent>
  fsPlaces(): Promise<Place[]>
  /** Filename search under the Files root (3 levels, 2000 entries, cached 60 s); accent/case-insensitive. */
  searchFiles(query: string): Promise<{ path: string; name: string }[]>
  /** `shell.showItemInFolder`; only on a user click. */
  revealInFinder(path: string): Promise<void>
  /** `shell.openPath`; documents, images, audio and video only. Any other type is shown in Finder and
   * rejects with a message that says so; sensitive paths are refused. Only on a user click. */
  openExternalPath(path: string): Promise<void>
  copyText(text: string): Promise<void>
  onChatEvent(cb: (e: ChatEvent) => void): () => void
  onChatRequest(cb: (storedId: string, req: ServerRequest) => void): () => void
  onChatStatus(cb: (s: ChatStatus) => void): () => void
  /**
   * The Close menu item (Cmd+W) asks the renderer to close the active pane tab. `cb` returns
   * whether it did; if not (or no answer within 300 ms) main hides the window. Returns unsubscribe.
   */
  onPaneCloseRequest(cb: () => boolean): () => void
  // ---- the engine's management (admin). Reads default `profile` to 'default'. Error messages start with a
  // `[code] ` tag: use adminErrorCode / adminErrorText from shared/admin. ----
  // The five admin lists answer `null` from the fallback handlers (startup failed): unavailable, not empty.
  adminSkills(profile?: string): Promise<AdminSkill[] | null>
  adminSkillContent(name: string, profile?: string): Promise<SkillContent>
  adminSetSkillEnabled(name: string, enabled: boolean, profile: string): Promise<void>
  /** `base` = the content the editor loaded; a skill changed meanwhile rejects with `[conflict] `.
   * Write channels (this and the other five setters) reject `Missing profile.` without a profile. */
  adminSaveSkillContent(name: string, content: string, base: string, profile: string): Promise<void>
  adminMcpServers(profile?: string): Promise<McpServer[] | null>
  /** Plugin-provided servers reject (the server answers 409). Applies to new sessions. */
  adminSetMcpEnabled(name: string, enabled: boolean, profile: string): Promise<void>
  adminMemoryEntries(profile?: string): Promise<MemoryEntry[] | null>
  adminMemoryEntry(id: string, profile?: string): Promise<MemoryDetail>
  adminSaveMemory(id: string, content: string, profile: string): Promise<void>
  /** Reload adminMemoryEntries after a delete (the deleted id is gone). */
  adminDeleteMemory(id: string, profile: string): Promise<void>
  adminModelInfo(profile?: string): Promise<ModelInfo>
  adminModelOptions(profile?: string): Promise<ModelOptions>
  /** First call with confirm=false; on `confirmRequired` ask the user, then call again with confirm=true. */
  adminSetModel(provider: string, model: string, confirm: boolean, profile: string): Promise<SetModelResult>
  adminSetModelEffort(effort: string, profile: string): Promise<{ ok: true }>
  adminProfiles(): Promise<AdminProfile[] | null>
  adminRecentArtifactsSource(limit?: number, profile?: string): Promise<ArtifactSource[] | null>
  // ---- per-bot settings (Bots > Settings) ----
  adminSoul(profile: string): Promise<ProfileSoul>
  adminSaveSoul(profile: string, content: string): Promise<void>
  adminSaveDescription(profile: string, description: string): Promise<void>
  adminRenameProfile(profile: string, newName: string): Promise<{ name: string }>
  adminToolsets(profile?: string): Promise<Toolset[] | null>
  adminSetToolset(name: string, enabled: boolean, profile: string): Promise<void>
  adminEnvKeys(profile?: string): Promise<EnvKey[] | null>
  adminSetEnvKey(key: string, value: string, profile: string): Promise<void>
  adminDeleteEnvKey(key: string, profile: string): Promise<void>
  /** The profile's `command_allowlist` (always-approved commands); rejects with Hungarian text when config.yaml cannot be read safely. */
  allowlistGet(profile: string): Promise<string[]>
  /** Removes one entry; only that line of config.yaml changes. Returns the list that remains. */
  allowlistRemove(profile: string, entry: string): Promise<string[]>
  /** Per-bot usage over the last 7 or 30 days (Bots > Usage); a failing profile comes back with `failed: true`. */
  usage(days: 7 | 30): Promise<BotUsage[]>
  /** Soft delete: the skill folder moves to `skills/.archive/<name>-<unix>`. */
  skillArchive(profile: string, name: string): Promise<void>
  /** Copies the skill folder to other profiles; `exists` lists targets that already have it (left untouched unless `overwrite`). */
  skillCopy(fromProfile: string, name: string, toProfiles: string[], overwrite: boolean): Promise<{ copied: string[]; exists: string[] }>
  /** Opens the skill's SKILL.md in the system editor. */
  skillOpen(profile: string, name: string): Promise<void>
  // ---- vault (password/OTP: renderer -> one invoke -> pty stdin, nowhere else) ----
  vaultOverview(): Promise<{ keys: VaultKey[]; sources: VaultSource[] }>
  vaultAdd(input: VaultLoginInput, profiles: string[]): Promise<void>
  /** `on` needs a password and an explicit otp (string, or null = no authenticator key). */
  vaultSetAccess(id: string, profile: string, on: boolean, password?: string, otp?: string | null): Promise<void>
  /** otp must be given: a string, or null = the key has no authenticator key. */
  vaultChangePassword(id: string, password: string, otp: string | null): Promise<void>
  vaultRemove(id: string): Promise<void>
  // ---- cron ----
  cronJobs(profile?: string): Promise<CronJob[]>
  cronRuns(jobId: string, limit?: number, profile?: string): Promise<CronRun[]>
  /** `projectId` as at `chatCreate`. `notLinked`: the job is made, but it could not be put into the project. */
  cronCreate(input: CronJobInput, profile?: string, projectId?: string): Promise<CronJob & { notLinked?: true }>
  cronUpdate(id: string, updates: CronJobUpdates, profile?: string): Promise<CronJob>
  cronPause(id: string, profile?: string): Promise<void>
  cronResume(id: string, profile?: string): Promise<void>
  cronTrigger(id: string, profile?: string): Promise<void>
  cronCancel(id: string, profile?: string): Promise<void>
  /** Task 8: the job runs on `to` from now on. Errors `cron.move.same` (it runs there) and `cron.move.unpaired`. */
  cronMove(id: string, to: 'mac' | 'vps', profile?: string): Promise<void>
  cronDelete(id: string, profile?: string): Promise<void>
  // ---- projects ----
  /** Every project with its numbers. Nothing else than `projectsSetEnabled` is accepted while the feature is off. */
  projects(): Promise<ProjectsState>
  /** What belongs to a project; null: what belongs to none. On the phone the apps have no url. */
  projectItems(id: string | null): Promise<ProjectItems>
  projectCreate(input: ProjectInput): Promise<Project>
  projectUpdate(id: string, patch: ProjectPatch): Promise<Project>
  /** Its conversations, documents, tasks, jobs and apps stay. */
  projectRemove(id: string): Promise<void>
  /** Puts one item into a project, or takes it out of every one (null). */
  projectLink(ref: ItemRef, id: string | null): Promise<void>
  /** What an approved proposal could not move stays as it is: it goes from `ProjectsState.left`, and nothing else changes. */
  projectLeaveOut(item: Pick<LeftItem, 'kind' | 'key'>): Promise<void>
  /** A task on the project's board, which is made now when there is none yet. */
  projectTaskCreate(id: string, input: ProjectTaskInput): Promise<{ board: string; id: string }>
  /** The absolute path of the project's documents folder, made now when it is missing; null without a documents folder. Not on the phone. */
  projectFolder(id: string): Promise<string | null>
  /** Moves a document (its path under the documents folder) into the project's folder. Not on the phone. */
  projectTakeDoc(id: string, path: string): Promise<void>
  /** The owner's answer to a bot's proposal, the only way that one becomes a project. Fails when it is decided already. */
  projectDecide(id: string, d: ProjectDecision): Promise<ProjectProposal>
  projectsSetEnabled(on: boolean): Promise<void>
  /** The folders that this window kept for conversations become projects; done once, a later call changes nothing. Not on the phone. */
  projectsImportFolders(s: FolderState): Promise<void>
  /** The list, a link, a proposal or the switch changed: read `projects` again. */
  onProjects(cb: () => void): () => void
  // ---- dictation (of the machine that answers; each has its own switch) ----
  dictationState(): Promise<DictationState>
  /** `pcm`: 16-bit little-endian, mono, 16 kHz, at most 5 minutes. Silence gives an empty text. */
  dictationTranscribe(pcm: Uint8Array): Promise<string>
  /** Turning it on starts the download and resolves with the state then; off deletes the model. The Mac refuses it from
   * the phone; a VPS, which has no window of its own, takes it from its page. */
  dictationSetOn(on: boolean): Promise<DictationState>
  /** Whether `dictationSetOn` works from this page. */
  dictationMaySwitch(): Promise<boolean>
  onDictation(cb: (s: DictationState) => void): () => void
  // ---- settings ----
  signOut(): Promise<void>
  /** Full name of the signed-in OS account (falls back to the login name). */
  userName(): Promise<string>
  getAppPrefs(): Promise<AppPrefs>
  setAppPrefs(patch: AppPrefsPatch): Promise<AppPrefs>
  // ---- phone ----
  mobileStatus(): Promise<MobileStatus>
  mobileSetEnabled(on: boolean): Promise<MobileStatus>
  /** Phone access without Tailscale on the phone: a public address of this Mac, open only while phone access is on too. */
  mobileSetPublic(on: boolean): Promise<MobileStatus>
  /** Tries again now to open it, or to take back what is left of it. How that goes comes with `onMobileStatus`. */
  mobileDoorRetry(): Promise<void>
  /** The owner knows that the public address has changed. */
  mobileAddressSeen(): Promise<void>
  mobilePairStart(): Promise<MobilePairing>
  mobileDevices(): Promise<MobileDevice[]>
  mobileRevoke(id: string): Promise<void>
  /** Mac only: the paired-device list changed (pair, revoke, push on/off). */
  onMobileDevicesChanged(cb: () => void): () => void
  /** Mac only: what `mobileStatus` gives has changed. */
  onMobileStatus(cb: (s: MobileStatus) => void): () => void
  // ---- published apps ----
  /** Opens the published app in its own window (a given version, or the current one). */
  appsOpen(slug: string, version?: number): Promise<void>
  /** Makes an older kept version the live one. */
  appsSetVersion(slug: string, version: number): Promise<void>
  /** Mac only: the published apps changed (publish, rename, install, thumbnail ready). */
  onAppsChanged(cb: () => void): () => void
  /** Deletes the app with all versions (and its desktop app). */
  appsRemove(slug: string): Promise<void>
  appsRename(slug: string, title: string): Promise<void>
  /** All published apps, newest first, with live facts (url, thumbnail, desktop install). */
  appsList(): Promise<PublishedAppView[]>
  /** Phone only (the bridge answers it): a short-lived path, `/api/app/<ticket>/`, that opens this app's current version. */
  appTicket(slug: string): Promise<{ path: string; expiresAt: number }>
  /** Shows the desktop app in Finder. */
  appsReveal(slug: string): Promise<void>
  /** Moves the desktop app to the Trash. */
  appsUninstall(slug: string): Promise<void>
  /** Creates ~/Applications/<Title>.app for the published app. */
  appsInstall(slug: string): Promise<void>
  /** Why the published-apps server is down (busy port), or null. */
  appsServerStatus(): Promise<{ error: string | null }>
  /** Tries to start the published-apps server again. */
  appsServerRetry(): Promise<void>
  /** How many installed desktop launchers still use the old bundle id or URL scheme (0 until a rename). */
  appsLegacyLaunchers(): Promise<number>
  /** "Update launchers": rebuilds exactly those launchers with the current bundle id and scheme. */
  appsRelaunchers(): Promise<{ rewritten: number }>
  /** 29: the app's self-update state (the top banner, the sidebar pill, Settings › Updates). */
  updateState(): Promise<UpdateState>
  /** 29: installs the downloaded update; 'confirm' while a bot turn runs (call again with force). */
  updateRestart(force?: boolean): Promise<'restarting' | 'confirm' | 'not-ready'>
  /** "Check for updates": a check now (ignored while one runs, while downloading and once ready). */
  updateCheck(): Promise<UpdateState>
  /** "Download": downloads an available update (automatic download is off). */
  updateDownload(): Promise<UpdateState>
  /** "Download updates automatically", stored in prefs.json. */
  updateSetAutoDownload(on: boolean): Promise<UpdateState>
  onUpdateState(cb: (s: UpdateState) => void): () => void
  /** Native folder picker; null when cancelled. */
  pickFolder(): Promise<string | null>
  /** The resolved UI language changed (Settings > Language); pushed to windows and phones. */
  onLanguage(cb: (lang: Lang) => void): () => void
  // ---- the edge tab (main/edge): its two windows call these, the app's own window gets `onEdgeTarget` ----
  edgeState(): Promise<EdgeState>
  onEdgeState(cb: (s: EdgeState) => void): () => void
  /** Opens that view next to the tab, or closes it when it is the open one. */
  edgeToggle(view: EdgeView): Promise<void>
  edgeClose(): Promise<void>
  /** How high the tab's content is (px). */
  edgeTabHeight(px: number): Promise<void>
  edgeDrag(phase: 'start' | 'move' | 'end'): Promise<void>
  /** Closes the small chat and opens this in the app's own window. */
  edgeOpenInApp(target: EdgeTarget): Promise<void>
  onEdgeTarget(cb: (target: EdgeTarget) => void): () => void
  /** The app settings were saved, from whichever window. */
  onAppPrefs(cb: (prefs: AppPrefs) => void): () => void
  // ---- documents (the phone may use them too, see shared/remote.ts) ----
  /** Whether this machine has documents: yes on the Mac, no on a server without a screen (a VPS; they stay on the Mac). */
  docsAvailable(): Promise<boolean>
  /** The Documents places (the document folders, Downloads, home folder). */
  docsPlaces(): Promise<Place[]>
  /** A folder listing with document titles, icons, sizes, last author and live bot presence. */
  docsList(path: string, showHidden: boolean): Promise<DocListing>
  docOpen(path: string): Promise<DocFile>
  /** Saves only if the file still has `baseHash` (else `{ ok: false, conflict }`); null = create/overwrite. */
  docWrite(path: string, text: string, baseHash: string | null): Promise<DocWriteResult>
  /** New `.md` named after the title in `dir`; returns its path. */
  docCreate(dir: string, title: string): Promise<string>
  docMkdir(parent: string, name: string): Promise<string>
  docRename(path: string, newName: string): Promise<string>
  docMove(paths: string[], destDir: string): Promise<string[]>
  /** To the Trash (never deleted outright). */
  docTrash(paths: string[]): Promise<void>
  /** Saves a pasted/dropped image into the document's assets/ folder; returns the relative link target. */
  docSaveImage(docPath: string, bytes: Uint8Array, name: string): Promise<string>
  /** Data URL of an image a document links to (relative to it); null when not a readable local image. */
  docImage(docPath: string, src: string): Promise<string | null>
  docVersions(path: string): Promise<DocVersion[]>
  docVersion(path: string, id: string): Promise<string | null>
  docRestore(path: string, id: string, baseHash: string | null): Promise<DocWriteResult>
  /** Sets the user's unsaved text aside in the history while a conflict is open (desktop only; the file is not written). */
  docStash(path: string, text: string): Promise<DocVersion | null>
  /** Whether a bot may use the app's doc_write / doc_append MCP tools (default on). */
  docToolsEnabled(profile: string): Promise<boolean>
  docSetToolsEnabled(profile: string, on: boolean): Promise<boolean>
  docWatch(path: string): Promise<void>
  docUnwatch(path: string): Promise<void>
  docLinks(path: string): Promise<DocLinks>
  docsPrefs(): Promise<DocsPrefs>
  docSetFavorite(path: string, on: boolean): Promise<DocsPrefs>
  /** Marks the bot as working on the document (presence) before its chat gets the message. */
  docShare(path: string, profile: string): Promise<void>
  /** Prints the given HTML to a PDF the user saves; false when cancelled. */
  docExportPdf(path: string, html: string): Promise<boolean>
  /** The same PDF as `docExportPdf`, as bytes, without the save dialog (the phone shares it); at most 20 MB. */
  docPdf(path: string, html: string): Promise<Uint8Array>
  onDocChanged(cb: (c: DocChange) => void): () => void
  onDocPresence(cb: (p: DocPresence) => void): () => void
  // ---- bot lifecycle, round 24 (every write is denied for the phone, see shared/remote.ts) ----
  /** Pause state (app prefs) + gateway state of every profile. */
  botLifecycle(): Promise<BotLifecycle[]>
  /** Stops (parks) the bot's gateway and pauses its enabled cron jobs; `interrupt` ends a live session. */
  botPause(name: string, interrupt?: boolean): Promise<PauseOutcome>
  /** Reverses exactly what `botPause` did. */
  botResume(name: string): Promise<PauseOutcome>
  /** `already: true` = it was running (409), not an error. */
  botGatewayStart(name: string): Promise<{ ok: true; already: boolean }>
  /** Runs in main; progress arrives on `onBotCreateProgress`. */
  botCreate(input: CreateBotInput): Promise<CreateBotResult>
  botDeletePreview(name: string): Promise<DeleteBotPreview>
  /** Main re-checks `typedName === name` and refuses `default`. */
  botDelete(name: string, typedName: string): Promise<DeleteBotResult>
  /** null = the save dialog was cancelled. */
  botExport(name: string): Promise<{ archive: string } | null>
  /** Shows the bot's own folder in Finder. */
  botReveal(name: string): Promise<void>
  onBotCreateProgress(cb: (p: CreateProgress) => void): () => void
  // ---- browser and screen (all denied for the phone, see shared/remote.ts) ----
  browserState(profile: string): Promise<BrowserState>
  /** Pushed on every change of a profile's browser (tabs, control, hold, takeover). */
  onBrowserChanged(cb: (s: BrowserState) => void): () => void
  /** "Use the browser": on = browser toolset + browser.cdp_url, off = both removed. */
  browserSetEnabled(profile: string, on: boolean): Promise<BrowserState>
  /** The panel's rectangle (window coordinates); null hides the native view. */
  browserAttach(profile: string, rect: BrowserRect | null): Promise<void>
  /** Still image instead of the native view while an HTML layer covers the panel. */
  browserFreeze(profile: string, on: boolean): Promise<void>
  browserNavigate(profile: string, url: string): Promise<void>
  browserNav(profile: string, op: BrowserNavOp): Promise<void>
  browserTab(profile: string, op: BrowserTabOp): Promise<void>
  /** Explicit hold (Take over) on / give back (Hand back). */
  browserHold(profile: string, held: boolean): Promise<void>
  /** "Type a code…": typed into the page only, never logged. */
  browserTypeText(profile: string, text: string): Promise<void>
  browserTakeoverAnswer(id: string, answer: TakeoverAnswer): Promise<void>
  /** ⋯ › Restart the browser / delete its data (after the renderer's confirmation). */
  browserClearData(profile: string): Promise<void>
  screenStatus(): Promise<CuaStatus>
  screenOpenSettings(pane: ScreenSettingsPane): Promise<void>
  screenGetPlace(profile: string): Promise<WorkPlace>
  /** Writes the toolsets; resolves with the place now in effect (the old one when a write failed, after a rejection). */
  screenSetPlace(profile: string, place: WorkPlace): Promise<WorkPlace>
  screenHold(profile: string, held: boolean): Promise<void>
  /** The held profiles (Screen Take over). */
  screenHoldState(): Promise<Record<string, ScreenHoldInfo>>
  /** Pushed on every hold change (window-only). */
  onScreenHoldChanged(cb: (s: Record<string, ScreenHoldInfo>) => void): () => void
  // ---- motor, round 27 (engine control is Mac-only; the phone may only read engineInfo) ----
  engineInfo(): Promise<EngineInfo>
  onEngineInfo(cb: (info: EngineInfo) => void): () => void
  /** Built-in only (`engine.notBuiltin` otherwise); a call while an install runs joins it. */
  engineInstall(kinds: EnginePackKind[]): Promise<void>
  onEngineProgress(cb: (p: Progress) => void): () => void
  /** Aborts the running engineInstall (its promise then rejects); a no-op when none runs. */
  engineInstallCancel(): Promise<void>
  /** Built-in: restart `hermes serve`; external: the same as restartServer. */
  engineRestart(): Promise<void>
  /** Built-in: start the children that gave up (`degraded`) again. */
  engineRetry(): Promise<void>
  /** Built-in: opens the engine's log folder in Finder. */
  engineOpenLogs(): Promise<void>
  /** THIRD_PARTY_NOTICES of the app, plus the active built-in core pack's; '' when the app's file is missing. */
  engineNotices(): Promise<string>
  /** Built-in: retry a rolled-back pack upgrade (clears the failure, applies or downloads the pinned pack). */
  engineUpgradeRetry(): Promise<void>
  /** Built-in: switch the memory backend. Installs the Hindsight pack first when it is chosen and missing, saves the
   * choice and restarts the engine (Hindsight starts or stops). Never migrates memories. */
  engineSetMemory(backend: MemoryBackend): Promise<void>
  /** Built-in, not in Hindsight mode: deletes the engine's Hindsight data and its pack (`engine.hindsightActive`
   * while Hindsight is the backend). */
  engineDeleteHindsightData(): Promise<void>
  // ---- home, round 30 (Mac-only: every method is denied on the phone) ----
  homebaseInfo(): Promise<HomebaseInfo>
  /** Preflight + install over SSH; the auth key only reaches one step's stdin. */
  homebaseAddVps(o: AddVpsInput): Promise<void>
  /** Moves the home to the machine `to` (the renderer confirms first). */
  homebaseMove(to: string, allowOverwrite: boolean): Promise<'moved' | 'rolledBack'>
  /** Pushed on every move step (window-only). */
  onHomebaseMoveProgress(cb: (p: MoveProgress) => void): () => void
  homebaseResolveConflict(winner: string): Promise<void>
  /** I7: a corrupt home.json is kept aside and this Mac becomes the home (explicit confirm). */
  homebaseResetCorrupt(confirm: boolean): Promise<void>
  homebaseHandsStatus(): Promise<HandsStatus>
  /** Exactly these bots work with the Mac's hands (adds the marked authorized_keys line). */
  homebaseHandsEnable(bots: string[]): Promise<void>
  /** Removes only our authorized_keys line and every bot's hands. */
  homebaseHandsRevoke(): Promise<void>
  /** Opens System Settings › Sharing (Remote Login stays the user's switch). */
  homebaseOpenRemoteLogin(): Promise<void>
  /** The only deletion; the renderer confirms first. */
  homebaseDeleteResting(): Promise<void>
  /** Shows or hides the home's web UI: beside a sidebar of `left` px, or without it under the strip (an old one-home state). */
  homebaseGuestView(show: boolean, left?: number): Promise<void>
  /** The VPS's page on screen sends the app somewhere (its machine switcher, its settings). */
  onVpsViewGo(cb: (to: VpsViewTo) => void): () => void
  /** The VPS's own Claude sign-in (main/homebase/vps-claude.ts). `login` installs Claude there first when needed. */
  homebaseVpsClaudeStatus(): Promise<ClaudeStatus>
  homebaseVpsClaudeLogin(): Promise<ClaudeStatus>
  homebaseVpsClaudeCancel(): Promise<void>
  homebaseVpsClaudeCode(code: string): Promise<boolean>
  homebaseVpsClaudeOpen(): Promise<boolean>
  /** A VPS with a Nisso of its own: its first setup, step by step (shared/own-vps.ts says what goes with each). */
  homebaseOwnVps(op: OwnVpsOp, arg?: unknown): Promise<unknown>
  /** The machine switcher: whether a peer of home.json answers over the tailnet (false when unknown). */
  homebasePeerReachable(id: string): Promise<boolean>
  /** Spec 2026-12-12: pair and seed the VPS again (the repair); `keep` picks whose bots stay (§13.1); confirm must be true. */
  homebaseRebuildVps(confirm: boolean, keep?: 'mac' | 'vps'): Promise<void>
  /** §12: push this Mac's matching server pack to the VPS and restart it there. */
  homebaseUpdateVps(): Promise<void>
  /** The Hindsight memory on the two machines; null without Hindsight or a VPS. */
  homebaseMemory(): Promise<MemoryHomeStatus | null>
  onHomebaseMemory(cb: (s: MemoryHomeStatus | null) => void): () => void
  /** The memory's home becomes `to`; `without`: the present home cannot be reached and is left behind. */
  homebaseMemoryMove(to: 'mac' | 'vps', without?: boolean): Promise<void>
  homebaseMemoryRetry(): Promise<void>
  /** Whether the VPS runs what this Mac carries; it is brought there by itself. */
  homebaseVpsUpdate(): Promise<VpsUpdateStatus>
  onHomebaseVpsUpdate(cb: (s: VpsUpdateStatus) => void): () => void
  /** Opens an item of the VPS on its own page, once that is on screen. */
  homebaseGuestOpen(key: string): Promise<void>
  /** What waits for the owner on the other own machines (shared/machines-inbox.ts). */
  othersInbox(): Promise<OtherMachine[]>
  onOthersInbox(cb: (m: OtherMachine[]) => void): () => void
  /** §7.8: the server's SSH host key, before anything runs on it: the owner compares the fingerprint once. */
  homebaseVpsHostKey(host: string): Promise<VpsHostKey>
  /** Spec https pairing §7.2: the read-only check before an https install (port, certificate way, warnings). */
  homebaseProbeVps(o: Pick<AddVpsInput, 'host' | 'user' | 'keyFile' | 'domain' | 'hostKey'>): Promise<VpsProbeResult>
  /** Set up by chatting (Mac only): the bot's proposal and the running install. Only these presses confirm or start. */
  homebaseVpsSetup(): Promise<VpsSetupState>
  onHomebaseVpsSetup(cb: (s: VpsSetupState) => void): () => void
  homebaseVpsSetupConfirm(shown: VpsSetupShown): Promise<void>
  homebaseVpsSetupStart(shown: VpsSetupShown, keep?: 'mac' | 'vps', fresh?: boolean): Promise<void>
  homebaseVpsSetupCancel(id: string): Promise<void>
  /** Spec https pairing phases 3 and 4: the VPS's public address, its paired devices, and the repairs. Mac only. */
  homebaseVpsEdge(): Promise<VpsEdgeInfo | null>
  homebaseVpsPairCode(): Promise<VpsPairingCode>
  homebaseVpsDevices(): Promise<VpsDevice[]>
  homebaseVpsRevoke(id: string): Promise<void>
  homebaseVpsAuthLog(limit: number): Promise<VpsAuthLogEntry[]>
  homebaseVpsRepair(o: VpsRepairInput): Promise<VpsAddressResult | null>
  /** The two-machine sync's state (also on the VPS's own web UI). */
  syncStatus(): Promise<import('./sync').SyncStatus>
  /** Selects the machine the app shows (spec 2026-12-18): nothing is paused, resumed or moved by it. */
  syncSetActive(to: 'mac' | 'vps'): Promise<import('./sync').SwitchResult>
  /** §5.6: the last week's files saved on both machines, not yet settled. */
  syncConflicts(): Promise<import('./sync').ConflictView[]>
  /** Settles a conflict: `restore` brings the other version back as a new save (Restore); otherwise OK. */
  syncSettleConflict(id: number, restore: boolean): Promise<void>
  /** §9: a bot's MCP servers and where each runs. */
  syncMcpPlaces(profile: string): Promise<import('./sync').McpPlaceView[]>
  syncSetMcpPlace(profile: string, server: string, macOnly: boolean): Promise<void>
  // ---- first-run wizard, round 28 (Mac-only: every method is denied on the phone) ----
  onboardingState(): Promise<OnboardingState>
  /** Pushed on every wizard change (window-only). */
  onOnboardingState(cb: (s: OnboardingState) => void): () => void
  onboardingAdvance(p: AdvancePayload): Promise<AdvanceResult>
  onboardingBack(): Promise<OnboardingState>
  onboardingProviders(): Promise<ProviderChoices>
  /** Built-in only: the engine's own Claude login (the `claude` CLI under the engine's CLAUDE_CONFIG_DIR). */
  onboardingClaudeStatus(): Promise<ClaudeStatus>
  /** Built-in only: `claude auth login` (it opens the browser); resolves when the sign-in ends. */
  onboardingClaudeLogin(): Promise<ClaudeStatus>
  onboardingClaudeLoginCancel(): Promise<void>
  /** The sign-in URL a running Claude login printed (to open it again), else null. */
  onboardingClaudeLoginUrl(): Promise<string | null>
  /** The code claude.ai shows after sign-in, for the running login. */
  onboardingClaudeLoginCode(code: string): Promise<boolean>
  /** Built-in only: the engine's device-code sign-in (ChatGPT subscription). */
  onboardingDeviceStart(provider: string): Promise<DeviceCodeStart>
  /** Long-polls (about 10 s) until the session leaves `pending`. */
  onboardingDevicePoll(provider: string, sessionId: string): Promise<DeviceCodeStatus>
  onboardingDeviceCancel(sessionId: string): Promise<void>
  /** Built-in only: a signed-in subscription provider becomes the main model (its recommended model). */
  /** `profile`: only on a VPS's page (Settings › Model); the setup means the main bot. */
  onboardingUseSubscription(provider: string, profile?: string): Promise<{ provider: string; model: string }>
  /** Built-in only. The key passes through to the built-in engine; it is never stored by the app. */
  onboardingSaveKey(provider: string, key: string): Promise<{ provider: string; model: string }>
  /** Built-in only: a model on a local server becomes the main model. */
  onboardingUseLocal(choice: LocalModelChoice): Promise<{ provider: string; model: string }>
  /** The model servers (Ollama, LM Studio) running on this Mac at their usual addresses. */
  localServers(): Promise<LocalServer[]>
  /** The model server at a typed address, with a key if it asks for one. */
  localProbe(url: string, key: string): Promise<LocalServer>
  /** Settings: a provider's key is checked and saved for one bot, which then uses its recommended model. */
  modelAddKey(provider: string, key: string, profile: string): Promise<{ provider: string; model: string }>
  /** Settings: a model on a local server becomes one bot's model. */
  modelUseLocal(choice: LocalModelChoice, profile: string): Promise<{ provider: string; model: string }>
  /** Sends the first message to the main assistant and waits (60 s) for its reply. */
  onboardingFirstTask(text: string): Promise<{ storedId: string }>
  /** Settings › Run the setup again. */
  onboardingRestart(): Promise<OnboardingState>
  /** Leaves a Settings re-run: the status goes back to done. */
  onboardingCancel(): Promise<OnboardingState>
  // ---- bringing things over from another assistant (Mac-only: every method is denied on the phone) ----
  /** Like the calls below it, it rejects with the reason where nothing can be brought over: in a home elsewhere, or while
   * the home moves. */
  importSources(): Promise<ImportSource[]>
  /** Asks for a folder. Null when the user cancelled. */
  importPickFolder(): Promise<ImportSource | null>
  /** Of a source that `importSources` or `importPickFolder` gave. `hindsight` of each agent is still null. */
  importScan(s: ImportSource): Promise<ImportAgent[]>
  /** Fills in `hindsight`, by agent id. Can be asked again. */
  importHindsight(s: ImportSource): Promise<Record<string, ImportHindsight>>
  /** Resolves when the agents are made; the rest goes on in the background. */
  importStart(c: ImportChoice): Promise<ImportState>
  importCancel(): Promise<ImportState>
  importState(): Promise<ImportState>
  /** Window-only. */
  onImportState(cb: (s: ImportState) => void): () => void
  /** Window-only: the notification of a finished import was clicked. */
  onOpenImport(cb: () => void): () => void
  // ---- sharing (Mac-only: every method is denied on the phone); the rest is in SharingHostApi and SharingGuestApi ----
  /** Whether this app has sharing at all; where it has not, every other sharing call is refused. */
  sharingAvailable(): Promise<boolean>
  /** Window-only. */
  onSharingChanged(cb: (o: SharingOverview) => void): () => void
  /** Window-only. */
  onGuestChanged(cb: (list: ConnectionView[]) => void): () => void
  /** Window-only. */
  onGuestToolAsk(cb: (q: ToolQuestion) => void): () => void
  /** Window-only: the question of this id is answered or withdrawn. */
  onGuestToolDone(cb: (id: string) => void): () => void
  /** Window-only: something of the guest's own MCP servers changed; ask `guestOwnMcp` again. */
  onGuestMcpChanged(cb: () => void): () => void
}

export const IPC = {
  getConn: 'nisso:getConn',
  login: 'nisso:login',
  restartServer: 'nisso:restartServer',
  conn: 'nisso:conn',
  inbox: 'nisso:inbox',
  approve: 'nisso:approve',
  inboxReject: 'nisso:inboxReject',
  inboxUnblock: 'nisso:inboxUnblock',
  requestChanges: 'nisso:requestChanges',
  markRead: 'nisso:markRead',
  inboxSnooze: 'nisso:inboxSnooze',
  inboxCloseNoAnswer: 'nisso:inboxCloseNoAnswer',
  inboxAnswerBlocked: 'nisso:inboxAnswerBlocked',
  inboxAnswerAsk: 'nisso:inboxAnswerAsk',
  inboxRestartStuck: 'nisso:inboxRestartStuck',
  inboxReleaseStuck: 'nisso:inboxReleaseStuck',
  inboxRunHere: 'nisso:inboxRunHere',
  inboxMoveHere: 'nisso:inboxMoveHere',
  inboxDiscussion: 'nisso:inboxDiscussion',
  inboxTalk: 'nisso:inboxTalk',
  inboxSay: 'nisso:inboxSay',
  inboxChanged: 'nisso:inboxChanged',
  bots: 'nisso:bots',
  botProfiles: 'nisso:botProfiles',
  recentSessions: 'nisso:recentSessions',
  taskDetail: 'nisso:taskDetail',
  attachmentDataUrl: 'nisso:attachmentDataUrl',
  boards: 'nisso:boards',
  sessionTasks: 'nisso:sessionTasks',
  stuckTasks: 'nisso:stuckTasks',
  reclaimTask: 'nisso:reclaimTask',
  resumeTask: 'nisso:resumeTask',
  board: 'nisso:board',
  updateTask: 'nisso:updateTask',
  commentTask: 'nisso:commentTask',
  assignees: 'nisso:assignees',
  boardChanged: 'nisso:boardChanged',
  openExternal: 'nisso:openExternal',
  openItem: 'nisso:openItem',
  openHome: 'nisso:openHome',
  openImport: 'nisso:openImport',
  presence: 'nisso:presence',
  presenceAck: 'nisso:presenceAck',
  paneCloseRequest: 'nisso:paneCloseRequest',
  paneCloseResult: 'nisso:paneCloseResult',
  chatOpen: 'nisso:chatOpen',
  chatOlder: 'nisso:chatOlder',
  chatCreate: 'nisso:chatCreate',
  chatSubmit: 'nisso:chatSubmit',
  chatUpload: 'nisso:chatUpload',
  chatUploadFile: 'nisso:chatUploadFile',
  chatForgetFile: 'nisso:chatForgetFile',
  chatSteer: 'nisso:chatSteer',
  chatInterrupt: 'nisso:chatInterrupt',
  chatRespond: 'nisso:chatRespond',
  chatClose: 'nisso:chatClose',
  chatUsage: 'nisso:chatUsage',
  chatLearnedSkills: 'nisso:chatLearnedSkills',
  chatContextBreakdown: 'nisso:chatContextBreakdown',
  chatCommands: 'nisso:chatCommands',
  chatSlash: 'nisso:chatSlash',
  sessions: 'nisso:sessions',
  sessionsPage: 'nisso:sessionsPage',
  sessionUpdate: 'nisso:sessionUpdate',
  sessionDelete: 'nisso:sessionDelete',
  chatStatus: 'nisso:chatStatus',
  chatImage: 'nisso:chatImage',
  botAvatar: 'nisso:botAvatar',
  hsBanks: 'nisso:hsBanks',
  hsStats: 'nisso:hsStats',
  hsTimeseries: 'nisso:hsTimeseries',
  hsGraph: 'nisso:hsGraph',
  hsEntity: 'nisso:hsEntity',
  hsMemories: 'nisso:hsMemories',
  memInfo: 'nisso:memInfo',
  memBanks: 'nisso:memBanks',
  memStats: 'nisso:memStats',
  memTimeseries: 'nisso:memTimeseries',
  memGraph: 'nisso:memGraph',
  memEntity: 'nisso:memEntity',
  memItems: 'nisso:memItems',
  memDailyLog: 'nisso:memDailyLog',
  setBotAvatar: 'nisso:setBotAvatar',
  fsList: 'nisso:fsList',
  fsRead: 'nisso:fsRead',
  fsPlaces: 'nisso:fsPlaces',
  searchFiles: 'nisso:searchFiles',
  revealInFinder: 'nisso:revealInFinder',
  openExternalPath: 'nisso:openExternalPath',
  copyText: 'nisso:copyText',
  chatEvent: 'nisso:chatEvent',
  chatRequest: 'nisso:chatRequest',
  chatStatusChanged: 'nisso:chatStatusChanged',
  adminSkills: 'nisso:adminSkills',
  adminSkillContent: 'nisso:adminSkillContent',
  adminSetSkillEnabled: 'nisso:adminSetSkillEnabled',
  adminSaveSkillContent: 'nisso:adminSaveSkillContent',
  adminMcpServers: 'nisso:adminMcpServers',
  adminSetMcpEnabled: 'nisso:adminSetMcpEnabled',
  adminMemoryEntries: 'nisso:adminMemoryEntries',
  adminMemoryEntry: 'nisso:adminMemoryEntry',
  adminSaveMemory: 'nisso:adminSaveMemory',
  adminDeleteMemory: 'nisso:adminDeleteMemory',
  adminModelInfo: 'nisso:adminModelInfo',
  adminModelOptions: 'nisso:adminModelOptions',
  adminSetModel: 'nisso:adminSetModel',
  adminSetModelEffort: 'nisso:adminSetModelEffort',
  adminProfiles: 'nisso:adminProfiles',
  adminRecentArtifactsSource: 'nisso:adminRecentArtifactsSource',
  adminSoul: 'nisso:adminSoul',
  adminSaveSoul: 'nisso:adminSaveSoul',
  adminSaveDescription: 'nisso:adminSaveDescription',
  adminRenameProfile: 'nisso:adminRenameProfile',
  adminToolsets: 'nisso:adminToolsets',
  adminSetToolset: 'nisso:adminSetToolset',
  adminEnvKeys: 'nisso:adminEnvKeys',
  adminSetEnvKey: 'nisso:adminSetEnvKey',
  adminDeleteEnvKey: 'nisso:adminDeleteEnvKey',
  allowlistGet: 'nisso:allowlistGet',
  allowlistRemove: 'nisso:allowlistRemove',
  usage: 'nisso:usage',
  skillArchive: 'nisso:skillArchive',
  skillCopy: 'nisso:skillCopy',
  skillOpen: 'nisso:skillOpen',
  vaultOverview: 'nisso:vaultOverview',
  vaultAdd: 'nisso:vaultAdd',
  vaultSetAccess: 'nisso:vaultSetAccess',
  vaultChangePassword: 'nisso:vaultChangePassword',
  vaultRemove: 'nisso:vaultRemove',
  cronJobs: 'nisso:cronJobs',
  cronRuns: 'nisso:cronRuns',
  cronCreate: 'nisso:cronCreate',
  cronUpdate: 'nisso:cronUpdate',
  cronPause: 'nisso:cronPause',
  cronResume: 'nisso:cronResume',
  cronTrigger: 'nisso:cronTrigger',
  cronMove: 'nisso:cronMove',
  cronCancel: 'nisso:cronCancel',
  cronDelete: 'nisso:cronDelete',
  projects: 'nisso:projects',
  projectItems: 'nisso:projectItems',
  projectCreate: 'nisso:projectCreate',
  projectUpdate: 'nisso:projectUpdate',
  projectRemove: 'nisso:projectRemove',
  projectLink: 'nisso:projectLink',
  projectLeaveOut: 'nisso:projectLeaveOut',
  projectTaskCreate: 'nisso:projectTaskCreate',
  projectFolder: 'nisso:projectFolder',
  projectTakeDoc: 'nisso:projectTakeDoc',
  projectDecide: 'nisso:projectDecide',
  projectsSetEnabled: 'nisso:projectsSetEnabled',
  projectsImportFolders: 'nisso:projectsImportFolders',
  projectsChanged: 'nisso:projectsChanged',
  dictationState: 'nisso:dictationState',
  dictationTranscribe: 'nisso:dictationTranscribe',
  dictationSetOn: 'nisso:dictationSetOn',
  dictationMaySwitch: 'nisso:dictationMaySwitch',
  dictationChanged: 'nisso:dictationChanged',
  signOut: 'nisso:signOut',
  userName: 'nisso:userName',
  getAppPrefs: 'nisso:getAppPrefs',
  setAppPrefs: 'nisso:setAppPrefs',
  mobileStatus: 'nisso:mobileStatus',
  mobileSetEnabled: 'nisso:mobileSetEnabled',
  mobileSetPublic: 'nisso:mobileSetPublic',
  mobileDoorRetry: 'nisso:mobileDoorRetry',
  mobileAddressSeen: 'nisso:mobileAddressSeen',
  mobilePairStart: 'nisso:mobilePairStart',
  mobileDevices: 'nisso:mobileDevices',
  mobileRevoke: 'nisso:mobileRevoke',
  mobileDevicesChanged: 'nisso:mobileDevicesChanged',
  mobileStatusChanged: 'nisso:mobileStatusChanged',
  appsOpen: 'nisso:appsOpen',
  appsChanged: 'nisso:appsChanged',
  appsSetVersion: 'nisso:appsSetVersion',
  appsRemove: 'nisso:appsRemove',
  appsRename: 'nisso:appsRename',
  appsList: 'nisso:appsList',
  appTicket: 'nisso:appTicket',
  appsReveal: 'nisso:appsReveal',
  appsUninstall: 'nisso:appsUninstall',
  appsInstall: 'nisso:appsInstall',
  appsServerStatus: 'nisso:appsServerStatus',
  appsServerRetry: 'nisso:appsServerRetry',
  appsLegacyLaunchers: 'nisso:appsLegacyLaunchers',
  appsRelaunchers: 'nisso:appsRelaunchers',
  updateState: 'nisso:updateState',
  updateRestart: 'nisso:updateRestart',
  updateCheck: 'nisso:updateCheck',
  updateDownload: 'nisso:updateDownload',
  updateSetAutoDownload: 'nisso:updateSetAutoDownload',
  updateStateChanged: 'nisso:updateStateChanged',
  pickFolder: 'nisso:pickFolder',
  language: 'nisso:language',
  appPrefsChanged: 'nisso:appPrefsChanged',
  edgeState: 'nisso:edgeState',
  edgeStateChanged: 'nisso:edgeStateChanged',
  edgeToggle: 'nisso:edgeToggle',
  edgeClose: 'nisso:edgeClose',
  edgeTabHeight: 'nisso:edgeTabHeight',
  edgeDrag: 'nisso:edgeDrag',
  edgeOpenInApp: 'nisso:edgeOpenInApp',
  edgeTarget: 'nisso:edgeTarget',
  docsAvailable: 'nisso:docsAvailable',
  docsPlaces: 'nisso:docsPlaces',
  docsList: 'nisso:docsList',
  docOpen: 'nisso:docOpen',
  docWrite: 'nisso:docWrite',
  docCreate: 'nisso:docCreate',
  docMkdir: 'nisso:docMkdir',
  docRename: 'nisso:docRename',
  docMove: 'nisso:docMove',
  docTrash: 'nisso:docTrash',
  docSaveImage: 'nisso:docSaveImage',
  docImage: 'nisso:docImage',
  docVersions: 'nisso:docVersions',
  docVersion: 'nisso:docVersion',
  docRestore: 'nisso:docRestore',
  docStash: 'nisso:docStash',
  docToolsEnabled: 'nisso:docToolsEnabled',
  docSetToolsEnabled: 'nisso:docSetToolsEnabled',
  docWatch: 'nisso:docWatch',
  docUnwatch: 'nisso:docUnwatch',
  docLinks: 'nisso:docLinks',
  docsPrefs: 'nisso:docsPrefs',
  docSetFavorite: 'nisso:docSetFavorite',
  docShare: 'nisso:docShare',
  docExportPdf: 'nisso:docExportPdf',
  docPdf: 'nisso:docPdf',
  docChanged: 'nisso:docChanged',
  docPresence: 'nisso:docPresence',
  botLifecycle: 'nisso:botLifecycle',
  botPause: 'nisso:botPause',
  botResume: 'nisso:botResume',
  botGatewayStart: 'nisso:botGatewayStart',
  botCreate: 'nisso:botCreate',
  botDeletePreview: 'nisso:botDeletePreview',
  botDelete: 'nisso:botDelete',
  botExport: 'nisso:botExport',
  botReveal: 'nisso:botReveal',
  botCreateProgress: 'nisso:botCreateProgress',
  browserState: 'nisso:browserState',
  browserChanged: 'nisso:browserChanged',
  browserSetEnabled: 'nisso:browserSetEnabled',
  browserAttach: 'nisso:browserAttach',
  browserFreeze: 'nisso:browserFreeze',
  browserNavigate: 'nisso:browserNavigate',
  browserNav: 'nisso:browserNav',
  browserTab: 'nisso:browserTab',
  browserHold: 'nisso:browserHold',
  browserTypeText: 'nisso:browserTypeText',
  browserTakeoverAnswer: 'nisso:browserTakeoverAnswer',
  browserClearData: 'nisso:browserClearData',
  screenStatus: 'nisso:screenStatus',
  screenOpenSettings: 'nisso:screenOpenSettings',
  screenGetPlace: 'nisso:screenGetPlace',
  screenSetPlace: 'nisso:screenSetPlace',
  screenHold: 'nisso:screenHold',
  screenHoldState: 'nisso:screenHoldState',
  screenHoldChanged: 'nisso:screenHoldChanged',
  engineInfo: 'nisso:engineInfo',
  engineInfoChanged: 'nisso:engineInfoChanged',
  engineInstall: 'nisso:engineInstall',
  engineInstallCancel: 'nisso:engineInstallCancel',
  engineProgress: 'nisso:engineProgress',
  engineRestart: 'nisso:engineRestart',
  engineRetry: 'nisso:engineRetry',
  engineOpenLogs: 'nisso:engineOpenLogs',
  engineNotices: 'nisso:engineNotices',
  engineUpgradeRetry: 'nisso:engineUpgradeRetry',
  engineSetMemory: 'nisso:engineSetMemory',
  engineDeleteHindsightData: 'nisso:engineDeleteHindsightData',
  homebaseInfo: 'nisso:homebaseInfo',
  homebaseAddVps: 'nisso:homebaseAddVps',
  homebaseMove: 'nisso:homebaseMove',
  homebaseMoveProgress: 'nisso:homebaseMoveProgress',
  homebaseResolveConflict: 'nisso:homebaseResolveConflict',
  homebaseResetCorrupt: 'nisso:homebaseResetCorrupt',
  homebaseHandsStatus: 'nisso:homebaseHandsStatus',
  homebaseHandsEnable: 'nisso:homebaseHandsEnable',
  homebaseHandsRevoke: 'nisso:homebaseHandsRevoke',
  homebaseOpenRemoteLogin: 'nisso:homebaseOpenRemoteLogin',
  homebaseDeleteResting: 'nisso:homebaseDeleteResting',
  homebaseGuestView: 'nisso:homebaseGuestView',
  homebaseVpsClaudeStatus: 'nisso:homebaseVpsClaudeStatus',
  homebaseVpsClaudeLogin: 'nisso:homebaseVpsClaudeLogin',
  homebaseVpsClaudeCancel: 'nisso:homebaseVpsClaudeCancel',
  homebaseVpsClaudeCode: 'nisso:homebaseVpsClaudeCode',
  homebaseVpsClaudeOpen: 'nisso:homebaseVpsClaudeOpen',
  homebaseOwnVps: 'nisso:homebaseOwnVps',
  homebaseRebuildVps: 'nisso:homebaseRebuildVps',
  homebaseUpdateVps: 'nisso:homebaseUpdateVps',
  homebaseMemory: 'nisso:homebaseMemory',
  homebaseMemoryChanged: 'nisso:homebaseMemoryChanged',
  vpsViewGo: 'nisso:vpsViewGo',
  homebaseMemoryMove: 'nisso:homebaseMemoryMove',
  homebaseMemoryRetry: 'nisso:homebaseMemoryRetry',
  homebaseVpsUpdate: 'nisso:homebaseVpsUpdate',
  homebaseVpsUpdateChanged: 'nisso:homebaseVpsUpdateChanged',
  homebaseGuestOpen: 'nisso:homebaseGuestOpen',
  othersInbox: 'nisso:othersInbox',
  othersInboxChanged: 'nisso:othersInboxChanged',
  homebaseVpsHostKey: 'nisso:homebaseVpsHostKey',
  homebaseProbeVps: 'nisso:homebaseProbeVps',
  homebaseVpsSetup: 'nisso:homebaseVpsSetup',
  homebaseVpsSetupChanged: 'nisso:homebaseVpsSetupChanged',
  homebaseVpsSetupConfirm: 'nisso:homebaseVpsSetupConfirm',
  homebaseVpsSetupStart: 'nisso:homebaseVpsSetupStart',
  homebaseVpsSetupCancel: 'nisso:homebaseVpsSetupCancel',
  homebaseVpsEdge: 'nisso:homebaseVpsEdge',
  homebaseVpsPairCode: 'nisso:homebaseVpsPairCode',
  homebaseVpsDevices: 'nisso:homebaseVpsDevices',
  homebaseVpsRevoke: 'nisso:homebaseVpsRevoke',
  homebaseVpsAuthLog: 'nisso:homebaseVpsAuthLog',
  homebaseVpsRepair: 'nisso:homebaseVpsRepair',
  syncStatus: 'nisso:syncStatus',
  syncSetActive: 'nisso:syncSetActive',
  syncConflicts: 'nisso:syncConflicts',
  syncSettleConflict: 'nisso:syncSettleConflict',
  syncMcpPlaces: 'nisso:syncMcpPlaces',
  syncSetMcpPlace: 'nisso:syncSetMcpPlace',
  homebasePeerReachable: 'nisso:homebasePeerReachable',
  onboardingState: 'nisso:onboardingState',
  onboardingStateChanged: 'nisso:onboardingStateChanged',
  onboardingAdvance: 'nisso:onboardingAdvance',
  onboardingBack: 'nisso:onboardingBack',
  onboardingProviders: 'nisso:onboardingProviders',
  onboardingSaveKey: 'nisso:onboardingSaveKey',
  onboardingClaudeStatus: 'nisso:onboardingClaudeStatus',
  onboardingClaudeLogin: 'nisso:onboardingClaudeLogin',
  onboardingClaudeLoginCancel: 'nisso:onboardingClaudeLoginCancel',
  onboardingClaudeLoginUrl: 'nisso:onboardingClaudeLoginUrl',
  onboardingClaudeLoginCode: 'nisso:onboardingClaudeLoginCode',
  onboardingDeviceStart: 'nisso:onboardingDeviceStart',
  onboardingDevicePoll: 'nisso:onboardingDevicePoll',
  onboardingDeviceCancel: 'nisso:onboardingDeviceCancel',
  onboardingUseSubscription: 'nisso:onboardingUseSubscription',
  onboardingUseLocal: 'nisso:onboardingUseLocal',
  localServers: 'nisso:localServers',
  localProbe: 'nisso:localProbe',
  modelAddKey: 'nisso:modelAddKey',
  modelUseLocal: 'nisso:modelUseLocal',
  onboardingFirstTask: 'nisso:onboardingFirstTask',
  onboardingRestart: 'nisso:onboardingRestart',
  onboardingCancel: 'nisso:onboardingCancel',
  importSources: 'nisso:importSources',
  importPickFolder: 'nisso:importPickFolder',
  importScan: 'nisso:importScan',
  importHindsight: 'nisso:importHindsight',
  importStart: 'nisso:importStart',
  importCancel: 'nisso:importCancel',
  importState: 'nisso:importState',
  importStateChanged: 'nisso:importStateChanged',
  sharingAvailable: 'nisso:sharingAvailable',
  sharingGet: 'nisso:sharingGet',
  sharingSetOn: 'nisso:sharingSetOn',
  sharingSources: 'nisso:sharingSources',
  sharingPickFolder: 'nisso:sharingPickFolder',
  sharingCheckFolder: 'nisso:sharingCheckFolder',
  sharingInvite: 'nisso:sharingInvite',
  sharingInvitePublic: 'nisso:sharingInvitePublic',
  sharingCancelPrepare: 'nisso:sharingCancelPrepare',
  sharingDoorRetry: 'nisso:sharingDoorRetry',
  sharingCancelInvite: 'nisso:sharingCancelInvite',
  sharingAnswer: 'nisso:sharingAnswer',
  sharingAddShare: 'nisso:sharingAddShare',
  sharingUpdateShare: 'nisso:sharingUpdateShare',
  sharingStartShare: 'nisso:sharingStartShare',
  sharingEndShare: 'nisso:sharingEndShare',
  sharingSetGuest: 'nisso:sharingSetGuest',
  sharingSuspend: 'nisso:sharingSuspend',
  sharingRevoke: 'nisso:sharingRevoke',
  sharingLog: 'nisso:sharingLog',
  sharingMemories: 'nisso:sharingMemories',
  sharingForget: 'nisso:sharingForget',
  sharingEnded: 'nisso:sharingEnded',
  sharingPutAway: 'nisso:sharingPutAway',
  sharingKept: 'nisso:sharingKept',
  sharingDeleteKept: 'nisso:sharingDeleteKept',
  sharingChanged: 'nisso:sharingChanged',
  guestConnections: 'nisso:guestConnections',
  guestJoin: 'nisso:guestJoin',
  guestRetry: 'nisso:guestRetry',
  guestForget: 'nisso:guestForget',
  guestDownload: 'nisso:guestDownload',
  guestOwnMcp: 'nisso:guestOwnMcp',
  guestLendMcp: 'nisso:guestLendMcp',
  guestForgetAlways: 'nisso:guestForgetAlways',
  guestAnswerTool: 'nisso:guestAnswerTool',
  guestChanged: 'nisso:guestChanged',
  guestToolAsk: 'nisso:guestToolAsk',
  guestToolDone: 'nisso:guestToolDone',
  guestMcpChanged: 'nisso:guestMcpChanged'
} as const

declare global {
  interface Window {
    nisso: NissoApi
  }
}
