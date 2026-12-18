import { join } from 'node:path'
import { readMarker } from './migration/copy'
import { builtinLayout, tildify } from './engine/paths'
import { memoryPackActiveIn } from './engine/state'
import { broadcaster } from './broadcast-electron'
import { languageChanged } from './i18n'
import { desktopFocused, isAttentive, setMobileVisible } from './attention'
import { homedir } from 'node:os'
import { app, BrowserWindow, nativeTheme, session, shell } from 'electron'
import { IPC } from '../shared/ipc'
import { setCurrentEngine } from './engine/current'
import { createEngine } from './engine/create'
import type { Engine } from './engine/types'
import { listProfiles } from './vault/service'
import { Presence } from './presence'
import type { AppPrefs } from '../shared/admin'
import { createAppPrefs, currentDocumentRoots, Prefs, type AppPrefsController } from './prefs'
import { StateFile } from './state-file'
import { DEFAULT_MCP_PORT, DEV_MCP_PORT, loadMcpConfig, saveMcpConfig } from './mcp/config'
import { startAppMcp, type AppMcp } from './mcp/server'
import { AppsService } from './apps/service'
import { DEFAULT_APPS_PORT, DEV_APPS_PORT } from './apps/server'
import { allowAppsInPaneTabs } from './apps/frame'
import { devSlot } from './app-instance'
import { captureThumbnail, createSandboxedAppWindow, isPublishedAppWindow } from './apps/electron-window'
import { openExternalChecked } from './ipc'
import { createDesktopInstaller } from './apps/desktop'
import { docsHome, docsService } from './docs/wiring'
import { browserTakeover } from './browser/wiring'
import { currentVpsTools } from './homebase/wiring'
import { OwnerTurns } from './mcp/owner-turn'
import { createOnboarding } from './onboarding/wiring'
import { createAdmin } from './admin/admin'
import { appMcpExtras, botCreator } from './bots/wiring'
import { HOMEBASE_ITEM_KEY } from '../core/homebase/items'
import { importerScriptDir } from './importer/helper'
import { createImporter, type Importer } from './importer/wiring'
import { createCoreServices, type CoreServices } from '../core/services'
import { electronHost } from './host-electron'
import type { OnboardingService } from './onboarding/service'
import { appEnv, sharingAvailable } from './app-env'
import { GuestStore } from './sharing/guests'
import type { SharingHost } from './sharing/host'
import { botInfo } from './bots/bot-info'
import { createSharing, createSharingHost, GuestToolsSlot } from './sharing/wiring'
import { setShareLookup } from './share-lock'
import type { ShareService } from './sharing/service'

export { setMobileVisible }

/** The Mac app's services: the Electron-free core (`core/services.ts`) plus the window-bound parts. */
export interface Services extends CoreServices {
  appPrefs: AppPrefsController
  /** Window-focus measurement (away time) for Home card. */
  presence: Presence
  /** Session summary -> Hindsight (retain); wired to agent start/exit in `terms`. */
  /** Bot-published local web apps: store, loopback server, app windows. */
  apps: AppsService
  /** The first-run wizard (28); optional so test fakes need not build it. */
  onboarding?: OnboardingService
  /** Brings things over from another assistant on this Mac. Only with the app's own engine. */
  importer?: Importer
  /** The bots lent to guests. */
  sharing: ShareService
  /** Lending them, where this app has that. */
  sharingHost?: SharingHost
  /** Which conversations the owner is having in this Mac's window (the VPS set-up tools work only there). */
  ownerTurns?: OwnerTurns
}

/** Same guard as the first-launch login item: packaged, not a dev renderer, installed in /Applications. */
export function loginItemAvailable(): boolean {
  if (!app.isPackaged || process.env.ELECTRON_RENDERER_URL) return false
  try {
    return app.isInApplicationsFolder()
  } catch {
    return false
  }
}

let engineInit: { prefs: Prefs; engine: Engine } | null = null

/**
 * Reads prefs.json, resolves the engine mode and sets the app's one engine (once). Called first thing at start, so the
 * inbox-signals skill install already targets the right engine home; createServices reuses the same prefs and engine.
 */
export function initEngine(): { prefs: Prefs; engine: Engine } {
  if (engineInit) return engineInit
  const userData = app.getPath('userData')
  const prefs = new Prefs(new StateFile(join(userData, 'prefs.json')), {
    osLocale: () => app.getLocale(),
    backupDir: join(userData, 'backups'),
    memoryPackActive: () => memoryPackActiveIn(builtinLayout(userData))
  })
  // Always the app's own engine. Dev against the mock server (BASE_URL) has none to start until the wizard chose it.
  const mode = !app.isPackaged && appEnv('BASE_URL') ? (prefs.get().engine.mode ?? 'external') : 'builtin'
  const engine = createEngine(mode, {
    userData,
    memoryBackend: () => prefs.get().engine.memory,
    // No tokenCrypto: the serve token lives for one run only (serve is restarted, never adopted, at every app
    // start), so the Keychain is not touched at launch; it is asked only when a feature stores a secret.
    providerPluginsDir: app.isPackaged ? join(process.resourcesPath, 'engine-plugins') : join(app.getAppPath(), 'engine', 'plugins')
  })
  setCurrentEngine(engine)
  engineInit = { prefs, engine }
  return engineInit
}

export async function createServices(): Promise<Services> {
  const { prefs, engine } = initEngine()
  // Dev only: point the app at the mock server (scripts/mock-engine) instead of the discovered engine.
  const devBase = !app.isPackaged ? appEnv('BASE_URL') : undefined
  const baseUrl = devBase || (await engine.baseUrl())
  let lent: ShareService | null = null
  let published: AppsService | null = null
  const core = createCoreServices({
    share: (profile) => {
      const s = lent?.list().find((x) => x.profile === profile.trim().toLowerCase())
      return s ? { guestId: s.guestId, guestName: s.guestName || profile, botName: botInfo(builtinLayout(app.getPath('userData')).home, s.sourceProfile).name } : null
    },
    host: electronHost(),
    engine,
    baseUrl,
    tokenFile: join(app.getPath('userData'), 'tokens.bin'),
    // Open-session requests also go to the inbox (with a notification) when nobody is looking.
    isRendererAttentive: () =>
      isAttentive(() => desktopFocused(BrowserWindow.getAllWindows().filter((w) => !isPublishedAppWindow(w)))),
    prefs,
    apps: () => published,
    listDocs: (dir) => docsService().list(dir, false),
    moveDocs: (paths, dir) => docsService().move(paths, dir),
    // Built-in: the generated serve token (default) or no auth (flag, see Task 15); the dev mock server keeps the login.
    authOptions: devBase ? {} : undefined
  })
  const { http, chat, inbox } = core
  // Every `prefers-color-scheme` (our window, published apps, native menus) follows this one switch.
  nativeTheme.themeSource = prefs.get().theme
  const appPrefs = createAppPrefs(prefs, {
    available: loginItemAvailable(),
    get: () => app.getLoginItemSettings().openAtLogin,
    // Same settings object as the first-launch registration (configureLoginItemOnce).
    set: (openAtLogin) => {
      const o = { openAtLogin, openAsHidden: true }
      app.setLoginItemSettings(o)
    }
  }, (lang) => {
    broadcaster.send(IPC.language, lang)
    languageChanged()
  }, () => {
    // 29: the switchover's marker (written once); the Settings note shows where the old data stayed.
    const m = readMarker(app.getPath('userData'))
    return m ? { from: tildify(m.from), at: m.at } : null
  }, (theme) => {
    nativeTheme.themeSource = theme
  }, (now) => {
    broadcaster.send(IPC.appPrefsChanged, now)
    appPrefsListeners.forEach((fn) => fn(now))
  })
  const appsPort = app.isPackaged ? DEFAULT_APPS_PORT : DEV_APPS_PORT + devSlot() * 10
  // Published apps open in a pane tab (an iframe in our renderer); everywhere else they stay unframeable.
  allowAppsInPaneTabs(session.defaultSession, appsPort, !app.isPackaged ? process.env.ELECTRON_RENDERER_URL : undefined)
  const apps = new AppsService({
    dir: join(app.getPath('userData'), 'published-apps'),
    file: new StateFile(join(app.getPath('userData'), 'published-apps.json')),
    inbox,
    capture: captureThumbnail,
    documentRoots: currentDocumentRoots,
    port: appsPort,
    desktop: createDesktopInstaller({
      appsDir: join(homedir(), 'Applications'),
      defaultIcon: app.isPackaged ? join(process.resourcesPath, 'icon.icns') : join(app.getAppPath(), 'build', 'icon.icns'),
      trash: (p) => shell.trashItem(p),
      reveal: (p) => shell.showItemInFolder(p)
    }),
    createWindow: createSandboxedAppWindow,
    openExternal: (url) => void openExternalChecked(url).catch(() => undefined)
  })
  published = apps
  apps.on('removed', (slug: string) => core.projects.itemDeleted({ kind: 'app', key: slug }))
  let importer: Importer | undefined
  const onboarding = createOnboarding({ prefs, engine, http, chat, importer: () => importer })
  if (engine.mode === 'builtin') {
    const admin = createAdmin(http)
    const serverVersion = async () => String((await http.get<{ version?: string }>('/api/health'))?.version ?? '')
    importer = createImporter({
      ...{ userData: app.getPath('userData'), scriptDir: importerScriptDir(app), engine, http, admin, cron: core.cron },
      createBot: botCreator({ admin, cron: core.cron, prefs, serverVersion, setAvatar: (p, url) => chat.setAvatar(p, url) }),
      appMcp: appMcpExtras(),
      backend: () => onboarding.memoryBackend(),
      conflict: () => inbox.items().some((i) => i.key === HOMEBASE_ITEM_KEY.conflict)
    })
  }
  const sharingDeps = {
    userData: app.getPath('userData'), engine, http, chat,
    memoryBackend: () => prefs.get().engine.memory,
    systemVersion: () => process.getSystemVersion?.(),
    // The host runs the endpoint of the guests' own tools; the shares ask it for theirs.
    guestTools: new GuestToolsSlot()
  }
  const sharing = createSharing(sharingDeps)
  lent = sharing
  const sharingHost = sharingAvailable(app.isPackaged) ? createSharingHost({ ...sharingDeps, shares: sharing, inbox, isPackaged: app.isPackaged }) : undefined
  // Deleting or renaming a bot that has shares, and moving the home, read the stored shares from here on.
  setShareLookup(() => sharing.list(), () => new GuestStore(app.getPath('userData')).load().guests.map((g) => g.name))
  const ownerTurns = new OwnerTurns(chat)
  // Such a message may come from the phone, so it never opens the tools for the owner at this Mac.
  core.talks.onSend = (id) => ownerTurns.said(id, 'elsewhere')
  return { ...core, ownerTurns, onboarding, importer, sharing, sharingHost, appPrefs, presence: new Presence(new StateFile(join(app.getPath('userData'), 'presence.json'))), apps }
}

/** Starts the app's MCP server for the engine (inbox, apps, documents, projects, takeover tools). */
export async function startDesktopMcp(s: Pick<Services, 'asks' | 'talks' | 'apps' | 'botProjects'>): Promise<AppMcp> {
  const userData = app.getPath('userData')
  return startAppMcp({
    asks: s.asks,
    talks: s.talks,
    apps: s.apps,
    docs: { service: docsService(), home: docsHome(), enabled: (p) => docsService().docToolsEnabled(p) },
    projects: s.botProjects,
    takeover: browserTakeover,
    vps: currentVpsTools,
    profiles: () => listProfiles(),
    config: loadMcpConfig(userData, undefined, app.isPackaged ? DEFAULT_MCP_PORT : DEV_MCP_PORT + devSlot() * 10),
    saveConfig: (c) => saveMcpConfig(userData, c)
  })
}

const appPrefsListeners = new Set<(p: AppPrefs) => void>()
/** The app settings were saved; tells what they are now. */
export function onAppPrefsChanged(fn: (p: AppPrefs) => void): void {
  appPrefsListeners.add(fn)
}
