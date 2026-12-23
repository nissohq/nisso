import { homedir } from 'node:os'
import type { OtherMachine } from '../shared/machines-inbox'
import { machineWork } from '../core/machine-work'
import { createHome } from './home'
import { macMachine, otherMachines } from './homebase/other-machines'
import { join } from 'node:path'
import { mkdtempSync, rmSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { writeFile } from 'node:fs/promises'
import { app, BrowserWindow, dialog, Menu, nativeTheme, net, powerMonitor, protocol, session, shell, systemPreferences, WebContentsView, type Session } from 'electron'
import { MEDIA_SCHEME } from '../shared/media'
import { createMediaHandler, MEDIA_SCHEME_PRIVILEGES } from './media/protocol'
import { IPC } from '../shared/ipc'
import { createPaneCloseBroker, menuTemplate } from './app-menu'
import { onLanguageChanged, tMain } from './i18n'
import { runNativeLogin } from './engine-api/login'
import { configureAppInstance } from './app-instance'
import { setPhoneNotify, showPhonePaired, startBackground } from './background'
import { startChannelsCleanup } from '../core/channels-cleanup'
import { setBackgroundStop } from './homebase/brain-control'
import { homebaseStartCheck } from './homebase/wiring'
import { computeStartPlan, TODAY, type StartPlan } from '../core/homebase/start-plan'
import { onHomeState, readHomeState } from '../core/homebase/state'
import { homeMode, type Peer } from '../shared/homebase'
import { bootMacSync } from './sync/boot'
import { currentGuestView, guestView, pinVerifyProc, setGuestView, setGuestViewFactory } from './homebase/guest-window'
import { vpsApi } from './homebase/vps-api'
import { electronHost } from './host-electron'
import { botInfo } from './bots/bot-info'
import { bridgeHomebase, guestOfAnother } from './mobile/home-route'
import { serveVpsView, vpsViewHosts } from './homebase/vps-view-host'
import { VPS_VIEW } from '../shared/vps-view'
import { clearHomebaseItem, raiseHomebaseItem, syncConflictItem } from '../core/homebase/items'
import { findResting, restingDue } from '../core/move/local-side'
import { currentLanguage, currentOwnerName, onBotsAnswerChanged, onOwnerNameChanged, startHidden } from './prefs'
import { documentFolders } from './docs/wiring'
import { startEdge } from './edge/start'
import { lockOwnWindow } from './own-window'
import { allowPermission, allowViewPermission, permissionHandlers, type PermissionFrame } from './permissions'
import { bootstrap } from './bootstrap'
import { isEdgeWindow } from './edge/edge-window'
import { handleIpc, setIpcRenderer } from './ipc-guard'
import { openExternalChecked, registerFallbackIpc, registerIpc, type Handlers } from './ipc'
import { isHealthy } from '../shared/engine'
import { setSensitiveDirs } from './files/fs-service'
import { publicWayIn, startSharing } from './sharing/wiring'
import { holdQuit } from './quit-hold'
import { hardwareIdReader } from './hardware-id'
import { createServices, initEngine, setMobileVisible, startDesktopMcp, type Services } from './services'
import { broadcaster } from './broadcast-electron'
import type { Presence } from './presence'
import { createPresenceWiring } from './presence-wiring'
import { StateFile } from './state-file'
import { DeviceStore } from './mobile/devices'
import { keepUploads } from './chat/uploads'
import { createLoopbackTailscale, createTailscale, DEFAULT_MOBILE_PORT, execFileExec, mobileDevPort } from './mobile/tailscale'
import type { BridgeOpts } from './mobile/server'
import { createPhoneAccess } from './mobile/phone-access'
import { expoSender } from './mobile/expo-push'
import { createAwayDetector, createPusher, loadOrCreateVapid } from './mobile/push'
import webpush from 'web-push'
import { PUSH_WHEN } from '../shared/mobile'
import { registerAppMcp } from './mcp/register'
import { setAppMcpUrlFor } from './bots/app-mcp'
import { listProfiles } from './vault/service'
import { installInboxSignalsSkill } from './skills/inbox-signals-skill'
import { createHomeIntegration } from './onboarding/home-integration'
import { settleAbandonedRerun } from './onboarding/service'
import { OnboardingStore } from './onboarding/store'
import { IDENTITY, allSchemes } from '../shared/identity'
import { appUrlFromArgv, createAppLinkRouter } from './apps/windows'
import { screenWindowHidden, screenWindowShown } from './screen/wiring'
import { browserWindowHidden, browserWindowShown, startBrowser, wiredBrowserHandlers } from './browser/wiring'
import { currentEngine } from './engine/current'
import { loadLock, parseLock } from './engine/lock'
import { builtinLayout } from './engine/paths'
import { prefetchForUpdate, runEngineUpgrade, upgradeInstall } from './engine/upgrade'
import { isSmoke, runSmoke } from './smoke'
import { createUpdateController, type UpdateController } from './updates/controller'
import { DmgUpdaterPort, feedUrl, githubNotesUrl } from './updates/dmg-port'
import { IDLE_UPDATE_STATE, type UpdateState } from '../shared/updates'
import { updateHandlers } from './updates/ipc'
import { migrateUserData, oldAppRunning } from './migration'
import { migrationErrorText, protectedUserDataDirs, runMigrationAtStart } from './migration/run'
import { appEnv, mobileEnv } from './app-env'

if (isSmoke(process.argv)) {
  // --smoke (29): only load the renderer in a hidden window, then exit 0/1. Nothing below runs: no single-instance
  // lock, no prefs, no engine, no skill install, no MCP registration, no phone bridge. A throwaway userData, so a
  // smoke run of an installed app never touches its real data.
  const smokeData = mkdtempSync(join(tmpdir(), 'nisso-smoke-'))
  app.setPath('userData', smokeData)
  void app.whenReady().then(() =>
    runSmoke({
      createWindow: () =>
        new BrowserWindow({
          show: false,
          webPreferences: { preload: join(import.meta.dirname, '../preload/index.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true }
        }),
      rendererFile: join(import.meta.dirname, '../renderer/index.html'),
      exit: (code) => {
        rmSync(smokeData, { recursive: true, force: true })
        app.exit(code)
      }
    })
  )
} else {
  /** This Mac's own items as the VPS's page shows them; null until the services run. */
  let macForVps: (() => OtherMachine[]) | null = null
  let mainWindow: BrowserWindow | null = null
  const paneClose = createPaneCloseBroker()
  /** 30: a guest Mac's home (the start plan's guestUi); its web UI fills the main window under the strip. */
  let guestHome: Peer | null = null
  /** Shared mode (spec 2026-12-12 §10): the VPS whose web UI the switcher shows; hidden until it is picked. */
  let vpsView: Peer | null = null
  /** The registered IPC handler table, kept for the mobile bridge. */
  let handlerTable: Handlers | null = null
  let quitting = false
  /** 29: true until the start-time migration decided; a second launch meanwhile must not open the main window. */
  let migrationPending = true
  /** Set once services exist: the renderer lost its state, so no chat session is open in it any more. */
  let rendererGone: () => void = () => {}
  /** The main window went away, hidden or for good: an invite that is being prepared in it is not wanted any more. */
  let inviteGone: () => void = () => {}

  // Before anything reads userData: dev gets its own dir; only one instance runs.
  // <scheme>://apps/<slug> (the installed desktop-app launchers, current or legacy scheme) opens that app's own window. Urls that arrive before
  // the services exist (cold start via `open-url`) are queued; such a launch keeps the main window hidden.
  // Until the services exist (startup failed): there is no app to open, so show the main window with its error banner.
  let appsOpen: (url: string) => boolean = () => (showWindow(), false)
  const appLinks = createAppLinkRouter((url) => appsOpen(url))
  const primary = configureAppInstance(app, (argv) => {
    const link = appUrlFromArgv(argv)
    if (link) appLinks.handle(link)
    else if (app.isReady() && !migrationPending) showWindow()
  })
  app.on('open-url', (e, url) => {
    e.preventDefault()
    appLinks.handle(url)
  })
  // The file viewers never read the app's own data (tokens, state, prefs).
  setSensitiveDirs(protectedUserDataDirs(app.getPath('appData'), app.getPath('userData')))
  // The chat's local media (images, videos, audio): must be declared before the app is ready.
  protocol.registerSchemesAsPrivileged([{ scheme: MEDIA_SCHEME, privileges: MEDIA_SCHEME_PRIVILEGES }])

  /** Dev only: a packaged build never follows ELECTRON_RENDERER_URL. */
  const devRendererUrl = (): string | undefined => (!app.isPackaged ? process.env.ELECTRON_RENDERER_URL : undefined)
  const rendererFile = (): string => join(import.meta.dirname, '../renderer/index.html')

  const ownRendererUrl = devRendererUrl() ?? pathToFileURL(rendererFile()).href
  setIpcRenderer(ownRendererUrl)

  function setPermissions(ses: Session, allow: (permission: string, frame: PermissionFrame) => boolean): void {
    const h = permissionHandlers(allow, () => systemPreferences.askForMediaAccess('microphone'))
    ses.setPermissionRequestHandler(h.request)
    ses.setPermissionCheckHandler(h.check)
  }

  /** Web permissions: denied by default; only clipboard-sanitized-write and the microphone, only for our renderer's top frame. */
  function installPermissionHandlers(): void {
    const own = { rendererUrl: ownRendererUrl }
    setPermissions(session.defaultSession, (permission, frame) => allowPermission(permission, frame, own))
  }

  let presence: Presence | null = null
  /** 29: the self-update loop; packaged builds only, created once the services run. */
  let updates: UpdateController | null = null
  /** This app's new engine was downloaded after the start (maybe before the update loop runs): the next launch uses it. */
  let engineWaiting = false

  /** The update state of a build that never updates (dev, no feed) or before the loop runs. */
  const quietUpdateState = (s: Services): UpdateState => ({ ...IDLE_UPDATE_STATE, current: app.getVersion(), autoDownload: s.prefs.get().autoDownloadUpdates })

  /** Never throws: in a dev build, or without a release repo in the identity, there are simply no updates. */
  async function startUpdates(s: Services): Promise<void> {
    const feed = feedUrl()
    if (!app.isPackaged || !feed) return
    const quit = new AbortController()
    app.on('before-quit', () => quit.abort())
    const port = new DmgUpdaterPort({
      feedUrl: feed,
      currentVersion: app.getVersion(),
      userData: app.getPath('userData'),
      exePath: app.getPath('exe'),
      fetch: (url, init) => net.fetch(url, { ...init, cache: 'no-store' }),
      openPath: (p) => shell.openPath(p),
      // Built-in engine only (without one the state names no active pack and nothing is downloaded).
      prepareEngine: async (lock, onPercent) => {
        const layout = builtinLayout(app.getPath('userData'))
        let shown = -1
        const install = upgradeInstall(layout, quit.signal, (p) => {
          const percent = p.phase === 'download' && p.total > 0 ? Math.floor((p.received / p.total) * 100) : shown
          if (percent === shown) return
          shown = percent
          onPercent(percent)
        })
        await prefetchForUpdate({ layout, lock: parseLock(lock), install })
      },
      quit: () => app.quit()
    })
    updates = createUpdateController({
      port,
      packaged: app.isPackaged,
      current: app.getVersion(),
      busy: () => s.chat.runningTurns() > 0,
      notesUrl: (v) => githubNotesUrl(v),
      onState: (st) => broadcaster.send(IPC.updateStateChanged, st),
      autoDownload: () => s.prefs.get().autoDownloadUpdates,
      saveAutoDownload: (on) => s.prefs.set({ autoDownloadUpdates: on }),
      // The install quits the app: without this the close handler would only hide the main window.
      beforeInstall: () => {
        quitting = true
      },
      relaunch: () => {
        quitting = true
        app.relaunch()
        app.quit()
      }
    })
    updates.start()
    if (engineWaiting) updates.engineReady()
    app.on('before-quit', () => updates?.stop())
  }
  const presenceWiring = createPresenceWiring({
    presence: () => presence,
    send: (info) => broadcaster.send(IPC.presence, info),
    windowFocused: () => windowFocused()
  })
  const presenceFocus = presenceWiring.focus
  const presenceSeen = presenceWiring.seen
  const windowFocused = (): boolean => !!mainWindow && !mainWindow.isDestroyed() && mainWindow.isFocused()

  function createWindow(hidden = false): BrowserWindow {
    const devUrl = devRendererUrl()
    const win = new BrowserWindow({
      width: 1280,
      height: 800,
      minWidth: 960,
      minHeight: 600,
      show: false,
      titleBarStyle: 'hiddenInset',
      trafficLightPosition: { x: 16, y: 14 },
      webPreferences: {
        preload: join(import.meta.dirname, '../preload/index.cjs'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true
      }
    })
    mainWindow = win
    const viewOf = (peer: Peer) =>
      guestView<WebContentsView>(
        {
          win,
          createView: (webPreferences, desk) => {
            const view = new WebContentsView({ webPreferences: desk ? { ...webPreferences, preload: join(import.meta.dirname, '../preload/vps-view.cjs') } : webPreferences })
            if (desk)
              serveVpsView(view.webContents.ipc, {
                origin: new URL(peer.url).origin,
                mainFrame: () => view.webContents.mainFrame,
                info: async () => ({
                  language: currentLanguage(),
                  ownerName: currentOwnerName(),
                  vps: { id: peer.id, name: peer.name },
                  separate: !!readHomeState(join(app.getPath('userData'), 'homebase'))?.separate,
                  hosts: await vpsViewHosts()
                }),
                go: (to) => {
                  if (win.isDestroyed()) return
                  win.webContents.focus()
                  win.webContents.send(IPC.vpsViewGo, to)
                },
                ready: desk.ready,
                closeResult: (id, handled) => paneClose.result(id, handled),
                others: () => macForVps?.() ?? [],
                openThere: (key) => {
                  if (win.isDestroyed()) return
                  win.webContents.focus()
                  win.webContents.send(IPC.openItem, key)
                }
              })
            // Spec https pairing D17: a self-signed VPS is trusted by its pinned key only, and only in this partition.
            view.webContents.session.setCertificateVerifyProc(peer.address?.pin ? pinVerifyProc(peer.address.host, peer.address.pin) : null)
            setPermissions(view.webContents.session, (permission, frame) => allowViewPermission(permission, frame, peer.url))
            return view
          },
          openExternal: (url) => openExternalChecked(url),
          pairUrl: async () => (await vpsApi({ userData: app.getPath('userData'), box: electronHost().secretBox }).pairingCode({ view: true })).url,
          viewName: () => `${hostname().replace(/\.local$/, '')} (view)`
        },
        peer
      )
    setGuestViewFactory(viewOf)
    if (guestHome || vpsView) {
      const g = viewOf((guestHome ?? vpsView)!)
      setGuestView(g)
      // A guest Mac (move mode) shows the home at once; in shared mode the VPS shows only when the switcher picks it.
      if (guestHome) g?.show()
    }
    win.on('focus', presenceFocus)
    win.on('blur', presenceSeen)
    win.on('hide', presenceSeen)
    win.on('hide', () => {
      browserWindowHidden(win)
      if (!win.isDestroyed() && (!win.isVisible() || win.isMinimized())) screenWindowHidden()
    })
    win.on('show', () => {
      browserWindowShown()
      screenWindowShown()
    })

    win.once('ready-to-show', () => {
      if (!hidden) win.show()
    })
    // Closing hides: the app keeps running in the menu bar. Cmd+Q / tray "Quit" really quit.
    win.on('close', (e) => {
      presenceSeen()
      inviteGone()
      if (quitting) return
      e.preventDefault()
      win.hide()
    })
    win.on('closed', () => {
      if (mainWindow === win) mainWindow = null
      rendererGone()
    })
    // Crash or reload/navigation of the main frame: the renderer's open chat sessions are gone.
    win.webContents.on('render-process-gone', () => rendererGone())
    win.webContents.on('did-start-navigation', (details) => {
      if (details.isMainFrame && !details.isSameDocument) rendererGone()
    })

    lockOwnWindow(win, devUrl)

    if (process.env.ELECTRON_RENDERER_URL || appEnv('DIAG')) {
      // Diagnostics (dev, or NISSO_DIAG=1 on a packaged build): surface renderer problems on stdout.
      const wc = win.webContents
      wc.on('console-message', (e) => console.log(`[renderer:${e.level}] ${e.message}`))
      wc.on('did-fail-load', (_e, code, desc) => console.log(`[renderer] did-fail-load ${code} ${desc}`))
      wc.on('render-process-gone', (_e, d) => console.log(`[renderer] gone: ${d.reason}`))
      wc.on('did-finish-load', () => {
        // Conn state arrives asynchronously over IPC; give it a moment before probing.
        setTimeout(() => void wc
          .executeJavaScript(`!!document.querySelector('[aria-label="${tMain('shell.routes.home')}"], .login-screen, .conn-banner')`)
          .then((ok) => console.log(`[renderer] mounted: ${ok}`)), 2000)
        void wc
          .executeJavaScript("document.querySelector('meta[http-equiv=\"Content-Security-Policy\"]')?.content ?? ''")
          .then((csp) => console.log(`[renderer] csp: ${csp}`))
      })
    }
    // Dev only: open a route (NISSO_ROUTE=bots, NISSO_TAB=runs) and/or submit a chat prompt (NISSO_SEND)
    // after load, for visual checks without a GUI.
    const devRoute = !app.isPackaged ? appEnv('ROUTE') : undefined
    const devSend = !app.isPackaged ? appEnv('SEND') : undefined
    const devTab = !app.isPackaged ? appEnv('TAB') : undefined // 'runs' -> Bots > Runs
    // NISSO_CLICK=<text>[,<text>…]: then click, in order, the first button whose text starts with each.
    const devClick = !app.isPackaged ? appEnv('CLICK') : undefined
    if (devRoute || devSend) {
      const label = devRoute ? tMain(`shell.routes.${devRoute}`) || devRoute : null // a route's label in the UI language
      const runsTabLabel = tMain('bots.section.runs')
      const script = `(async () => {
        const wait = async (fn) => { for (let i = 0; i < 200; i++) { const v = fn(); if (v) return v; await new Promise((r) => setTimeout(r, 100)) } return null }
        const label = ${JSON.stringify(label)}, text = ${JSON.stringify(devSend ?? null)}
        if (label) (await wait(() => document.querySelector('[aria-label="' + label + '"]')))?.click()
        if (${JSON.stringify(devTab === 'runs')}) (await wait(() => [...document.querySelectorAll('[role=tab]')].find((t) => t.textContent === ${JSON.stringify(runsTabLabel)})))?.click()
        for (const click of ${JSON.stringify((devClick ?? '').split(',').filter(Boolean))}) {
          ;(await wait(() => [...document.querySelectorAll('button')].find((b) => b.textContent.trim().startsWith(click))))?.click()
          await new Promise((r) => setTimeout(r, 400))
        }
        if (!text) return 'route'
        const ta = await wait(() => document.querySelector('textarea.composer-input'))
        if (!ta) return 'no composer'
        await new Promise((r) => setTimeout(r, 800))
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(ta, text)
        ta.dispatchEvent(new Event('input', { bubbles: true }))
        await new Promise((r) => setTimeout(r, 200))
        ta.closest('form')?.requestSubmit()
        return 'sent'
      })()`
      win.webContents.once('did-finish-load', () => {
        void win.webContents
          .executeJavaScript(script)
          .then((r) => console.log(`[dev] route/send: ${r}`))
          .catch((e) => console.error('[dev] route/send failed:', e))
      })
    }
    // Dev only: open the first N (1-3) inbox items from Home, each in its own pane column (Cmd+click).
    const devOpenItems = !app.isPackaged ? Math.min(3, Number(appEnv('OPEN_ITEMS')) || 0) : 0
    if (devOpenItems > 0) {
      const script = `(async () => {
        const wait = async (fn) => { for (let i = 0; i < 200; i++) { const v = fn(); if (v) return v; await new Promise((r) => setTimeout(r, 100)) } return null }
        const rows = await wait(() => { const r = document.querySelectorAll('.home .card-list .row'); return r.length >= ${devOpenItems} ? [...r] : null })
        if (!rows) return 'no rows'
        rows.slice(0, ${devOpenItems}).forEach((row, i) => row.dispatchEvent(new MouseEvent('click', { bubbles: true, metaKey: i > 0 })))
        return 'opened ' + ${devOpenItems}
      })()`
      win.webContents.once('did-finish-load', () => {
        void win.webContents
          .executeJavaScript(script)
          .then((r) => console.log(`[dev] open items: ${r}`))
          .catch((e) => console.error('[dev] open items failed:', e))
      })
    }
    // Dev only: NISSO_OPEN_FILE=<path>[,<path>…] opens each file as a top tab after load (the last shown),
    // for viewer screenshots. The renderer listens for the event (App.tsx).
    const devOpenFiles = !app.isPackaged ? (appEnv('OPEN_FILE') ?? '').split(',').filter(Boolean) : []
    if (devOpenFiles.length > 0) {
      const script = `(async () => {
        const wait = async (fn) => { for (let i = 0; i < 200; i++) { const v = fn(); if (v) return v; await new Promise((r) => setTimeout(r, 100)) } return null }
        if (!(await wait(() => document.querySelector('.app .rail')))) return 'no app'
        await new Promise((r) => setTimeout(r, 1000))
        const paths = ${JSON.stringify(devOpenFiles)}
        paths.forEach((path) => window.dispatchEvent(new CustomEvent('nisso:dev-open-file', { detail: { path } })))
        await new Promise((r) => setTimeout(r, 500))
        return 'opened ' + ${devOpenFiles.length} + ', tabs=' + document.querySelectorAll('.topbar [role=tab]').length
      })()`
      win.webContents.once('did-finish-load', () => {
        void win.webContents
          .executeJavaScript(script)
          .then((r) => console.log(`[dev] open file: ${r}`))
          .catch((e) => console.error('[dev] open file failed:', e))
      })
    }
    // Dev only: NISSO_NEW_CHAT=1 clicks the top strip's "+" to open a fresh chat tab, for shell screenshots.
    if (!app.isPackaged && appEnv('NEW_CHAT') === '1') {
      const script = `(async () => {
        const wait = async (fn) => { for (let i = 0; i < 200; i++) { const v = fn(); if (v) return v; await new Promise((r) => setTimeout(r, 100)) } return null }
        await new Promise((r) => setTimeout(r, 1200))
        const btn = await wait(() => document.querySelector('.topbar .pane-tab-new'))
        btn?.click()
        await new Promise((r) => setTimeout(r, 400))
        return 'tabs=' + document.querySelectorAll('.topbar [role=tab]').length
      })()`
      win.webContents.once('did-finish-load', () => {
        void win.webContents
          .executeJavaScript(script)
          .then((r) => console.log(`[dev] new chat: ${r}`))
          .catch((e) => console.error('[dev] new chat failed:', e))
      })
    }
    // Dev only: NISSO_CLOSE_CHECK=1 fires the Close menu item, then a synthetic Cmd+W key, and logs tab
    // count + window visibility around each (manual check of the menu <-> pane round-trip).
    if (!app.isPackaged && appEnv('CLOSE_CHECK') === '1') {
      const tabs = () => win.webContents.executeJavaScript("document.querySelectorAll('.topbar [role=tab]').length") as Promise<number>
      const pause = (ms: number) => new Promise((r) => setTimeout(r, ms))
      win.webContents.once('did-finish-load', () => {
        void (async () => {
          await pause(5000)
          win.focus()
          console.log(`[dev] close-check before: tabs=${await tabs()} visible=${win.isVisible()}`)
          Menu.getApplicationMenu()?.getMenuItemById('pane-close')?.click()
          await pause(500)
          console.log(`[dev] close-check after menu item: tabs=${await tabs()} visible=${win.isVisible()}`)
          win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'W', modifiers: ['meta'] })
          win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'W', modifiers: ['meta'] })
          await pause(500)
          console.log(`[dev] close-check after Cmd+W input: tabs=${await tabs()} visible=${win.isVisible()}`)
          // Then close until no tab is left: the next Close must hide the window.
          for (let i = 0; i < 3; i++) {
            Menu.getApplicationMenu()?.getMenuItemById('pane-close')?.click()
            await pause(500)
            console.log(`[dev] close-check menu #${i + 2}: tabs=${await tabs()} visible=${win.isVisible()}`)
          }
        })().catch((e) => console.error('[dev] close-check failed:', e))
      })
    }
    // Dev only: NISSO_THEME=dark|light|system forces the appearance for theme screenshots.
    if (!app.isPackaged && appEnv('THEME')) {
      const t = appEnv('THEME')
      if (t === 'dark' || t === 'light' || t === 'system') nativeTheme.themeSource = t
    }
    const shotPath = !app.isPackaged ? appEnv('SCREENSHOT') : undefined
    if (shotPath) {
      // Dev only: write a PNG of the window after load (default ~8 s; NISSO_SCREENSHOT_DELAY ms).
      const delay = Number(appEnv('SCREENSHOT_DELAY')) || 8000
      win.webContents.once('did-finish-load', () => {
        setTimeout(() => {
          void win.webContents
            .capturePage()
            .then((img) => writeFile(shotPath, img.toPNG()))
            .then(() => console.log(`[dev] screenshot written: ${shotPath}`))
            .catch((e) => console.error('[dev] screenshot failed:', e))
        }, delay)
      })
    }
    if (devUrl) {
      void win.loadURL(devUrl)
    } else {
      void win.loadFile(rendererFile())
    }
    return win
  }

  function showWindow(): BrowserWindow {
    const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow : createWindow()
    win.show()
    if (win.isMinimized()) win.restore()
    win.focus()
    return win
  }

  const MOBILE_PORT = DEFAULT_MOBILE_PORT
  /** As sharing's: what is not taken back by then stays on the internet until the next start. */
  const MOBILE_QUIT_CAP_MS = 8000

  /** Phone bridge: controller over the registered handler table, IPC for the Settings section, restore on start. */
  function startMobile(s: Services, pushHome: boolean): void {
    if (!handlerTable) return
    const userData = app.getPath('userData')
    const devices = new DeviceStore(new StateFile(join(userData, 'mobile-devices.json')))
    // Dev override: own port on plain loopback, Tailscale left alone (the installed app may own both).
    const devPort = mobileDevPort(process.env, app.isPackaged)
    // Web Push is optional: a failure here leaves push off and the rest of the phone access running.
    let push: BridgeOpts['push']
    let away: { dispose(): void } | null = null
    let pushing: { dispose(): void } | null = null
    try {
      const vapid = loadOrCreateVapid(new StateFile(join(userData, 'mobile-vapid.json')))
      if (!vapid) throw new Error('no VAPID keys')
      const detector = createAwayDetector(powerMonitor)
      away = detector
      const pusher = createPusher({
        devices,
        vapid,
        choices: PUSH_WHEN,
        expo: expoSender(),
        send: (sub, payload, opts) => webpush.sendNotification(sub, payload, opts),
        items: () => s.inbox.items(),
        isEnabled: () => controller.isEnabled(),
        isAway: detector.isAway,
        visibleDeviceIds: () => controller.visibleDeviceIds()
      })
      pushing = pusher
      push = {
        publicKey: pusher.publicKey,
        subscribe: (id, sub) => void devices.setPush(id, sub),
        unsubscribe: (id) => void devices.setPush(id, null),
        test: pusher.test,
        when: pusher.when,
        setWhen: (id, when) => void devices.setPushWhen(id, when)
      }
      // 30: only the home pushes (a guest's bridge still pairs and serves).
      if (pushHome) setPhoneNotify(pusher.notify)
    } catch (e) {
      console.error('Mobile push setup failed:', e instanceof Error ? e.message : e)
    }
    devices.on('changed', () => broadcaster.send(IPC.mobileDevicesChanged))
    const controller = createPhoneAccess({
      userData,
      prefs: s.prefs,
      tailscale: devPort !== null ? createLoopbackTailscale() : createTailscale(execFileExec()),
      devices,
      way: publicWayIn(app.isPackaged, process.env, 'mobilePublic'),
      hardwareId: hardwareIdReader(),
      paired: (name) => showPhonePaired(s.prefs, { showWindow }, name),
      // As the start plan: with an engine that is not ours no home is read.
      isGuest: () => s.engine.mode === 'builtin' && guestOfAnother(userData),
      changed: (st) => broadcaster.send(IPC.mobileStatusChanged, st),
      bridge: {
        handlers: handlerTable,
        broadcaster,
        chat: s.chat,
        snapshot: () => ({ conn: s.connection.getState(), inbox: s.inbox.items() }),
        botName: (id) => botInfo(s.engine.home(), id).name,
        staticDir: join(import.meta.dirname, '../renderer'),
        devMode: !app.isPackaged && mobileEnv('DEV') === '1',
        port: devPort ?? MOBILE_PORT,
        push,
        uploads: keepUploads(devices),
        docFolders: documentFolders,
        // A phone opens a published app through a ticket; the bridge passes it on to the apps server here.
        apps: { currentVersion: (slug) => s.apps.store.get(slug)?.currentVersion ?? null, port: () => s.apps.port() },
        // The dev listener is plain loopback http; everywhere else TLS ends in front of the bridge.
        appScheme: devPort !== null ? 'http' : 'https',
        // 30: /api/home, and a guest Mac forwards the phone to the home.
        ...bridgeHomebase(userData, guestHome !== null)
      }
    })
    onHomeState(() => controller.homeChanged())
    powerMonitor.on('resume', () => controller.wake())
    setMobileVisible(() => controller.anyVisible())
    handleIpc(IPC.mobileStatus, () => controller.status())
    handleIpc(IPC.mobileSetEnabled, (on: unknown) => controller.setEnabled(on === true))
    handleIpc(IPC.mobileSetPublic, (on: unknown) => controller.setPublic(on === true))
    handleIpc(IPC.mobileDoorRetry, () => controller.doorRetry())
    handleIpc(IPC.mobileAddressSeen, () => controller.addressSeen())
    handleIpc(IPC.mobilePairStart, () => controller.pairStart())
    handleIpc(IPC.mobileDevices, () => controller.devices())
    handleIpc(IPC.mobileRevoke, (id: unknown) => controller.revoke(String(id ?? '')))
    // Quit is held while the bridge stops and its addresses are taken back, the public one first.
    holdQuit(app, {
      stop: () => {
        setPhoneNotify(null)
        away?.dispose()
        pushing?.dispose()
        return controller.stop({ unpublish: true })
      },
      capMs: MOBILE_QUIT_CAP_MS
    })
    void controller.start().catch((e) => console.error('Mobile bridge start failed:', e instanceof Error ? e.message : e))
  }

  /** Inside the 8 s quit backstop: the built-in children get 6 s in total (SIGTERM, then SIGKILL), less what the import
   * took to stop. */
  const ENGINE_QUIT_GRACE_MS = 6000

  /** Built-in engine only: start it in the background, and hold every quit until its children are stopped. */
  function startOwnedEngine(s: Services): void {
    const upgradeAbort = new AbortController()
    // Resume or apply a pack upgrade, start the engine on whatever pack is active, then fetch a new pinned pack in the
    // background (it applies at the next launch). Errors only log.
    void runEngineUpgrade(s.engine, { layout: builtinLayout(app.getPath('userData')), lock: loadLock(), signal: upgradeAbort.signal, alone: s.importer && ((update, signal) => s.importer!.gate.update(update, signal)), onWaiting: () => {
      engineWaiting = true
      updates?.engineReady()
    } }).catch((e) =>
      console.error('Engine start failed:', e instanceof Error ? e.message : e)
    )
    let stopping: Promise<void> | null = null
    let stopped = false
    app.on('before-quit', (e) => {
      if (stopped) return
      upgradeAbort.abort()
      // Held on every re-entry (the mobile bridge re-quits) until the stop is done, then quit once more.
      e.preventDefault()
      if (stopping) return
      // The import first, so that it finds the engine's end no failure (a second at most).
      const deadline = Date.now() + ENGINE_QUIT_GRACE_MS
      stopping = Promise.resolve(s.importer?.run.stop())
        .catch(() => undefined)
        .then(() => s.engine.stop({ graceMs: Math.max(0, deadline - Date.now()) }))
        .catch((err) => console.error('Engine stop failed:', err instanceof Error ? err.message : err))
        .finally(() => {
          stopped = true
          setImmediate(() => app.quit())
        })
    })
  }

  function launchedAtLogin(): boolean {
    try {
      return startHidden(app.getLoginItemSettings?.())
    } catch {
      return false
    }
  }

  // Quit must always finish: SIGTERM/SIGINT (dev stop, launchctl, `kill`) used to be ignored by the main process, and a
  // stuck before-quit handler (a view, the relay, the mobile bridge) would hang the app forever. Every handler has its own
  // cap; this is the backstop that ends the process if one of them still does not return.
  // Cancelling a quit is not supported: once before-quit ran, the backstop exits even if a later handler would cancel.
  const QUIT_BACKSTOP_MS = 8000
  let backstop = false
  app.on('before-quit', () => {
    quitting = true
    if (backstop) return // re-entered (the mobile bridge's re-quit): one timer is enough
    backstop = true
    setTimeout(() => app.exit(0), QUIT_BACKSTOP_MS).unref?.()
  })
  for (const sig of ['SIGTERM', 'SIGINT'] as const) process.on(sig, () => app.quit())

  /**
   * Own app menu: Close (Cmd+W) asks the renderer to close the active pane tab first and hides the
   * window (close-to-hide, as its close button) only if it did not, or did not answer in 300 ms.
   * Registered outside registerIpc: it must work in fallback mode too, as long as a window exists.
   */
  function installAppMenu(): void {
    handleIpc(IPC.paneCloseResult, (id: unknown, handled: unknown) => paneClose.result(id, handled))
    const onClose = () => {
      const win = BrowserWindow.getFocusedWindow() ?? (mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() ? mainWindow : null)
      if (!win) return
      if (isEdgeWindow(win)) return win.close() // it has no tabs to close first
      paneClose.request({
        // The VPS's page covers this window's own tabs: it closes its own.
        send: (id) => void ((win === mainWindow && currentGuestView()?.send(VPS_VIEW.close, id)) || win.webContents.send(IPC.paneCloseRequest, id)),
        hide: () => {
          if (!win.isDestroyed()) win.close()
        }
      })
    }
    const buildMenu = () => Menu.setApplicationMenu(Menu.buildFromTemplate(menuTemplate({ isPackaged: app.isPackaged, onClose })))
    buildMenu()
    onLanguageChanged(buildMenu)
  }

  if (primary) app.whenReady().then(async () => {
    // 29: a renamed app takes over the legacy userData first (before prefs load), once. Inert for today's identity.
    const migration = await runMigrationAtStart({
      packaged: app.isPackaged,
      appData: app.getPath('appData'),
      newDir: app.getPath('userData'),
      ask: async () => {
        const r = await dialog.showMessageBox({
          type: 'warning',
          message: tMain('migration.quitOld.title'),
          detail: tMain('migration.quitOld.body'),
          buttons: [tMain('migration.quitOld.retry'), tMain('migration.quitOld.quit')],
          defaultId: 0,
          cancelId: 1
        })
        return r.response === 0 ? 'retry' : 'quit'
      },
      error: (e) => dialog.showErrorBox(tMain('errors.migration.title'), migrationErrorText(e, tMain)),
      quit: () => app.quit(),
      check: oldAppRunning,
      migrate: migrateUserData
    }).catch((e) => {
      // Fails closed (never 'none'): continuing would start on an empty userData and skip the migration for good.
      console.error('userData migration failed:', e instanceof Error ? e.message : e)
      dialog.showErrorBox(tMain('errors.migration.title'), migrationErrorText(e, tMain))
      app.quit()
      return 'quit' as const
    })
    migrationPending = false
    if (migration === 'quit') return
    installPermissionHandlers()
    session.defaultSession.protocol.handle(MEDIA_SCHEME, createMediaHandler({ home: homedir(), sensitiveDirs: () => [app.getPath('userData')] }))
    installAppMenu()
    try {
      // Packaged only: a dev run would register the bare Electron binary as the handler.
      if (app.isPackaged) for (const scheme of allSchemes()) app.setAsDefaultProtocolClient(scheme)
    } catch (e) {
      console.error('Protocol registration failed:', e instanceof Error ? e.message : e)
    }
    // The engine first: prefs decide the mode, and the skill below must land in that engine's home.
    let homeIntegration: ReturnType<typeof createHomeIntegration> | null = null
    try {
      const { prefs } = initEngine()
      // A re-run abandoned by quitting is done again before the status is read below (else this launch skips the skill).
      settleAbandonedRerun(prefs, new OnboardingStore(new StateFile(join(app.getPath('userData'), 'onboarding.json'))))
      // C1 (28): no write into an engine home before onboarding is done (an existing install is done: unchanged).
      homeIntegration = createHomeIntegration({
        status: () => prefs.get().onboarding.status,
        installSkill: () => void installInboxSignalsSkill(currentEngine().home()),
        // Up also with the gateway held back (degraded/engine.gatewayUnverified): serve and the home are there.
        engineReady: () => currentEngine().mode !== 'builtin' || isHealthy(currentEngine().status(), currentEngine().statusDetail()),
        onEngineReady: (cb) => currentEngine().on('status', (st) => isHealthy(st, currentEngine().statusDetail()) && cb())
      })
      homeIntegration.startup()
    } catch (e) {
      console.error('Engine selection failed:', e instanceof Error ? e.message : e)
    }
    // 30: the start gate. External mode and a Mac-only user (no home.json) get today's plan without reading anything
    // but one existsSync; a guest or a conflict starts no engine, timers or push.
    let plan: StartPlan = { ...TODAY }
    let restingDueNow = false
    let homebaseInUse = false
    let peerUnchecked = false
    const gate = () =>
      computeStartPlan({
        mode: currentEngine().mode,
        userData: app.getPath('userData'),
        // Only with a home.json: a resting home older than 30 days is offered for deletion (the user decides).
        onState: () => {
          homebaseInUse = true
          restingDueNow = findResting(app.getPath('userData')).some((r) => restingDue(r.at, Date.now()))
        }
      })
    try {
      plan = gate()
      // C1/I10: with a home.json (never for a Mac-only user or external mode) the VPS is asked before anything starts,
      // and an interrupted move is finished first. Then the gate runs again on what that left on disk.
      if (homebaseInUse) {
        const check = await homebaseStartCheck({ userData: app.getPath('userData'), engine: currentEngine() }).catch((e) => {
          console.error('Homebase peer check failed:', e instanceof Error ? e.message : e)
          return { conflict: false, timedOut: false }
        })
        peerUnchecked = check.timedOut
        plan = gate()
        if (check.conflict) plan = { engine: false, background: false, push: false, guestUi: false, conflict: true }
      }
    } catch (e) {
      console.error('Homebase start gate failed:', e instanceof Error ? e.message : e)
      // Fail safe: a built-in install with an unreadable homebase must not risk a second running home.
      try {
        if (currentEngine().mode === 'builtin') plan = { engine: false, background: false, push: false, guestUi: false, conflict: true }
      } catch {
        /* no engine at all: keep today's plan */
      }
    }
    try {
      const st = readHomeState(join(app.getPath('userData'), 'homebase'))
      if (homeMode(st) === 'shared') vpsView = st?.peers.find((p) => p.kind === 'vps') ?? null
    } catch (e) {
      console.error('VPS view lookup failed:', e instanceof Error ? e.message : e)
    }
    if (plan.guestUi) {
      try {
        const st = readHomeState(join(app.getPath('userData'), 'homebase'))
        guestHome = st?.peers.find((p) => p.id === st.home) ?? null
      } catch (e) {
        console.error('Guest home lookup failed:', e instanceof Error ? e.message : e)
      }
    }
    // After createServices: the skill text carries the owner's name and language from the prefs. Gated like the startup
    // write (C1): nothing is written into an engine home before onboarding is done.
    const installSkill = () => homeIntegration?.startup()
    await bootstrap({
      createServices,
      registerIpc: (s) => {
        handlerTable = registerIpc(s, { ...wiredBrowserHandlers(), ...updateHandlers(() => updates, () => quietUpdateState(s), (on) => s.prefs.set({ autoDownloadUpdates: on })) })
      },
      start: (s) => {
        installSkill()
        onLanguageChanged(installSkill)
        onOwnerNameChanged(installSkill)
        onBotsAnswerChanged(installSkill)
        inviteGone = () => void s.sharingHost?.sharingCancelPrepare()
        rendererGone = () => {
          s.chat.rendererGone()
          inviteGone()
        }
        appsOpen = (url) => s.apps.openUrl(url)
        app.on('before-quit', () => void s.apps.stop().catch(() => undefined))
        s.apps
          .start()
          .finally(() => appLinks.ready())
        presence = s.presence
        powerMonitor.on('suspend', presenceSeen)
        powerMonitor.on('lock-screen', presenceSeen)
        powerMonitor.on('resume', presenceWiring.wake)
        powerMonitor.on('unlock-screen', presenceWiring.wake)
        if (windowFocused()) presenceFocus()
        // Nisso has no messaging channels: once per machine their tokens, platforms and pairings go before the engine
        // starts, and the jobs' channel deliveries once its API answers.
        try {
          const cleanup = startChannelsCleanup({ engine: s.engine, dataDir: app.getPath('userData'), http: s.http, inbox: s.inbox })
          app.on('before-quit', () => cleanup.stop())
        } catch (e) {
          console.error('Channels cleanup failed:', e instanceof Error ? e.message : e)
        }
        // Spec 2026-12-18: the engine and its gateway start whatever machine is selected; the sync starts beside them.
        const shared = bootMacSync(s, app.getPath('userData'))
        if (plan.engine && s.engine.owned) startOwnedEngine(s)
        shared?.start()
        // What waits on the VPS, for this Mac's lists; and this Mac's, for the VPS's page in the window.
        const tellVps = (): void => void currentGuestView()?.send(VPS_VIEW.othersChanged, macForVps?.() ?? [])
        const homeOf = createHome(s.http)
        const work = machineWork({ profiles: () => listProfiles(join(s.engine.home(), 'profiles')), sessions: (profile) => s.chat.sessionsPage({ profile }), boards: () => homeOf.boards(), board: (slug) => homeOf.board(slug) }, { onChange: tellVps })
        macForVps = () => macMachine(app.getPath('userData'), s.inbox.items(), (id) => botInfo(s.engine.home(), id).name, work())
        s.inbox.on('changed', tellVps)
        syncConflictItem(s.inbox, plan.conflict)
        if (peerUnchecked) raiseHomebaseItem(s.inbox, 'peerUnchecked')
        else if (homebaseInUse) clearHomebaseItem(s.inbox, 'peerUnchecked')
        if (restingDueNow) raiseHomebaseItem(s.inbox, 'resting')
        // 28: an interrupted built-in install (relaunch after the mode step, crash) starts again; errors only log.
        void s.onboarding?.resume().catch((e) => console.error('Onboarding resume failed:', e instanceof Error ? e.message : e))
        s.onboarding?.on('finished', () => void homeIntegration?.finished())
        s.connection.start()
        if (!app.isPackaged && appEnv('AUTOLOGIN') === '1' && s.auth.state === 'signed-out') {
          // Dev only: "open the browser" = GET the authorize URL and follow the redirect to our loopback callback.
          void runNativeLogin(s.baseUrl, s.auth, async (url) => {
            void fetch(url).catch((e) => console.error('[dev] autologin fetch failed:', e))
          })
            .then(() => console.log('[dev] autologin: signed in'))
            .catch((e) => console.error('[dev] autologin failed:', e))
        }
        // Tray/notifications are extras: their failure must not drop the app into fallback mode.
        try {
          setBackgroundStop(startBackground(s, { showWindow }, { timers: plan.background }))
        } catch (e) {
          console.error('the engine background start failed:', e)
        }
        // After the background: its first answer is what the notifications compare with.
        otherMachines()?.start()
        // Not on a Mac that only shows another machine's Nisso: it has no bots of its own.
        if (plan.background && !guestHome) {
          try {
            startEdge(s, { showWindow }, { file: rendererFile(), devUrl: devRendererUrl() })
          } catch (e) {
            console.error('Edge tab start failed:', e instanceof Error ? e.message : e)
          }
        }
        // The bots' embedded browsers and their CDP relay; a failure only disables the Browser tab. Never log the relay url.
        startBrowser(s, () => mainWindow).catch((e) => console.error('Browser start failed:', e instanceof Error ? e.message : e))
        // App tools for the engine; a failure only disables the MCP. Never log its URL (it carries the secret).
        startDesktopMcp(s)
          .then((mcp) => {
            app.on('before-quit', () => void mcp.stop().catch(() => undefined)) // idempotent, see the mobile handler
            setAppMcpUrlFor((p) => mcp.urlFor(p)) // a bot created later registers itself with the running server
            // Only the packaged app owns the engine registration; dev opts in once with NISSO_REGISTER_MCP=1.
            if (app.isPackaged || appEnv('REGISTER_MCP') === '1') {
              // C1 (28): only once onboarding is done (right away for an existing install, else when the wizard ends).
              return homeIntegration?.mcpReady(() =>
                registerAppMcp((p) => mcp.urlFor(p), listProfiles()).then((r) => {
                  console.info(`App MCP registered in ${r.changed.length} profile(s), ${r.failed.length} failed`)
                  return { failed: r.failed.length }
                })
              )
            }
          })
          .catch((e) => console.error('App MCP start failed:', e instanceof Error ? e.message : e))
        void startUpdates(s).catch((e) => console.error('Update check setup failed:', e instanceof Error ? e.message : e))
        // Not on a machine that is not the home.
        if (plan.background && s.sharingHost) startSharing(app, s.sharingHost, powerMonitor)
        void s.dictation.start()
        app.on('before-quit', () => void s.dictation.stop())
        // Last, and isolated: a phone-bridge failure must never affect the rest of startup.
        try {
          startMobile(s, plan.push)
        } catch (e) {
          console.error('Mobile bridge setup failed:', e instanceof Error ? e.message : e)
        }
      },
      registerFallbackIpc: (e) => {
        registerFallbackIpc(e)
        appLinks.ready()
      },
      // Launched by the login item: window exists but stays hidden until the tray/dock/notification opens it.
      createWindow: () => void createWindow(launchedAtLogin() || appLinks.pending())
    })
    app.on('activate', () => void showWindow())
  })

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
  })
}
