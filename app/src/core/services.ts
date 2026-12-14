import { join } from 'node:path'
import { ChatService, type ChatServiceOptions } from '../main/chat/service'
import { AuthManager, type AuthOptions } from '../main/engine-api/auth'
import { Connection } from '../main/engine-api/connection'
import { EngineHttp, HTTP_TIMEOUT_MS } from '../main/engine-api/http'
import { createEngineGate } from '../main/engine/readiness'
import { TokenStore } from '../main/engine-api/token-store'
import { authOptionsFor } from '../main/engine/create'
import type { Engine } from '../main/engine/types'
import { createCronAdmin, type CronAdmin } from '../main/admin/cron'
import { InboxStore } from '../main/inbox/store'
import { InboxActions } from '../main/inbox/actions'
import { AskService } from '../main/inbox/asks'
import { DiscussionService } from '../main/inbox/discussions'
import { createHome } from '../main/home'
import { installPrefs } from '../main/i18n'
import { currentDocumentRoots, Prefs } from '../main/prefs'
import { setDocumentRoots } from '../main/files/fs-service'
import { StateFile } from '../main/state-file'
import type { Host } from './host'

/** The host-independent brain: everything the Mac app and the headless server share (no window, no Electron). */
export interface CoreServices {
  /** The app's one engine (external = the user's own engine, today's behaviour; builtin = app-owned). */
  engine: Engine
  baseUrl: string
  auth: AuthManager
  http: EngineHttp
  connection: Connection
  inbox: InboxStore
  /** inbox actions; shared by the IPC handlers and the background timers. */
  inboxActions: InboxActions
  /** Owner inbox MCP tools (message_owner, ask_owner): ask records (<data>/asks.json) and their inbox items. */
  asks: AskService
  /** Chat sessions; its socket is bound by the background wiring while signed in. */
  chat: ChatService
  /** <data>/prefs.json; the notify path reads notificationsEnabled from it on every notification. */
  prefs: Prefs
  /** The cron admin (scheduled jobs of every profile). */
  cron: CronAdmin
  /** One seeded chat session per inbox task (<data>/discussions.json). */
  discussions: DiscussionService
}

export interface CoreServicesOptions {
  host: Host
  engine: Engine
  baseUrl: string
  /** The sealed engine login tokens (the Mac: `<userData>/tokens.bin`). */
  tokenFile: string
  /** Someone is looking (a focused window or a visible phone): open-session requests then skip the inbox. */
  isRendererAttentive: () => boolean
  /** ChatServiceOptions.share. */
  share?: ChatServiceOptions['share']
  /** The prefs already loaded at start (the Mac's `initEngine`); built from `<data>/prefs.json` when absent. */
  prefs?: Prefs
  /** Overrides `authOptionsFor(engine)` (the Mac's dev mock server keeps the login). */
  authOptions?: AuthOptions
}

/**
 * Builds the host-independent services. The construction order and the file names under `host.paths.data` are the
 * Mac's from before the split (`main/services.ts`), so an existing userData reads the same.
 */
export function createCoreServices(o: CoreServicesOptions): CoreServices {
  const { host, engine, baseUrl } = o
  const data = host.paths.data
  const prefs = o.prefs ?? new Prefs(new StateFile(join(data, 'prefs.json')), { backupDir: join(data, 'backups') })
  const store = new TokenStore(o.tokenFile, {
    encrypt: (s) => host.secretBox.seal(s),
    decrypt: (b) => host.secretBox.open(b)
  })
  // Built-in: the generated serve token (default) or no auth (flag); the dev mock server keeps the login.
  const auth = new AuthManager(baseUrl, store, undefined, undefined, undefined, o.authOptions ?? authOptionsFor(engine))
  // Built-in: requests wait while the engine installs or starts (no ServerUnreachableError storm at launch).
  const http = new EngineHttp(baseUrl, auth, fetch, HTTP_TIMEOUT_MS, createEngineGate(engine))
  const connection = new Connection(baseUrl, auth)
  const inbox = new InboxStore(new StateFile(join(data, 'state.json')))
  const chat = new ChatService(http, inbox, { isRendererAttentive: o.isRendererAttentive, profileDir: (p) => engine.profileDir(p), share: o.share })
  installPrefs(prefs)
  setDocumentRoots(currentDocumentRoots)
  const cron = createCronAdmin(http)
  const home = createHome(http)
  const discussions = new DiscussionService({
    chat,
    taskDetail: (board, id) => home.taskDetail(board, id),
    userData: data
  })
  const inboxActions = new InboxActions(http, inbox, chat)
  const asks = new AskService({
    file: new StateFile(join(data, 'asks.json')),
    inbox,
    kanban: {
      taskStatus: (b, id) => home.taskDetail(b, id).then((d) => d.task.status),
      // The relay text is already wrapped with the reply-language line.
      comment: (b, id, text) => home.commentTask(b, id, text, false),
      ready: (b, id) => home.updateTask(b, id, { status: 'ready' }).then(() => undefined),
      boards: () => home.boards().then((bs) => bs.map((b) => b.slug))
    }
  })
  inboxActions.onAskClose = (item, reason) => asks.closeAsk(item, reason)
  return { engine, baseUrl, auth, http, connection, inbox, inboxActions, asks, chat, prefs, cron, discussions }
}
