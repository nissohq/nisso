import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { useHomeView } from './machines/store'
import { useAllItems } from './machines/others'
import { readOpenKey, readOtherKey } from '../shared/machines-inbox'
import { openSettings, setSettingsSection } from './settings/sectionStore'
import { KeptDictation } from './dictation/KeptDictation'
import { VpsSetupCard } from './homebase/VpsSetupCard'
import { useOnVps, VpsShell } from './homebase/VpsShell'
import { GuestStrip } from './homebase/GuestStrip'
import { MachineStrip } from './machines/MachineStrip'
import { badgeCount } from '../shared/inbox'
import { useEngine } from './hooks/useEngine'
import { useInboxState } from './hooks/useInbox'
import { renderTab, type TabContext } from './pane/renderers'
import { PaneColumns } from './shell/PaneColumns'
import { createPaneStore, PaneStoreProvider, type PaneTab } from './pane/store'
import { Home } from './pages/Home'
import { Profile } from './pages/Profile'
import { InboxPage } from './pages/InboxPage'
import { Tasks } from './pages/Tasks'
import { Bots } from './pages/Bots'
import { Files } from './pages/Files'
import { Cron } from './pages/Cron'
import { PublishedAppsPage } from './apps/PublishedAppsPage'
import { SettingsPage } from './settings/SettingsPage'
import { SessionsPage } from './pages/SidebarPages'
import { noteAuthState } from './artifacts/useArtifacts'
import { ConnectionBanner, FeedNotice } from './shell/ConnectionBanner'
import { UpdateBanner } from './components/UpdateBanner'
import { ImportBanner } from './importer/ImportProgress'
import { ImportHost } from './importer/ImportHost'
import { isMobile, isOnMac, isVpsView } from './mobile/platform'
import { LoginScreen } from './shell/LoginScreen'
import { TopTabs } from './shell/TopTabs'
import { NavProvider, type Nav } from './shell/Nav'
import type { BotSection } from '../shared/bots'
import { QuickSearchHost } from './search/CommandPalette'
import { BotCreateHost } from './bots/create/BotCreateHost'
import { PaneHostProvider, type PaneHost } from './shell/PaneHost'
import { SessionSidebar } from './shell/SessionSidebar'
import { useSettingsSection } from './settings/sectionStore'
import { unreadStore } from './sessions/unread'
import { parseProjectHash, projectHash, ROUTE_LABELS, type ProjectTab, type Route } from './shell/routes'
import { ProjectDialogHost } from './projects/ProjectDialog'
import { ProjectPage } from './projects/ProjectPage'
import { ProjectsPage } from './projects/ProjectsPage'
import { ErrorBoundary } from './ui/ErrorBoundary'
import { translateLive } from '../shared/i18n/errors'
import { isRemote, parseRemote } from '../shared/sharing-guest'
import { GuestToolStack } from './guest/GuestToolCard'
import { HostGroups } from './guest/HostGroups'
import { openJoin } from './guest/joinSignal'
import { useGuestConnections } from './guest/useGuest'
import { useSharingAvailable } from './hooks/useSharingAvailable'
import { Onboarding } from './onboarding/Onboarding'
import { OPEN_SESSION_KEY } from './onboarding/steps/FirstTaskStep'

/** Only these open the wizard; anything else (done, missing, unreadable) keeps the shell. */
const isWizardStatus = (s: unknown): boolean => s === 'pending' || s === 'in-progress'

/** Unique per openFile call, so a consumed reveal is never mistaken for a new one. */
let revealSeq = 0

function localStore(): Storage | null {
  try {
    return window.localStorage
  } catch {
    return null
  }
}

export function App() {
  const onVps = useOnVps()
  const [nav, setNav] = useState<{ route: Route; bot?: string; botSection?: BotSection; project?: string; projectTab?: ProjectTab; reveal?: Nav['reveal'] }>(() => parseProjectHash(window.location.hash) ?? { route: 'home' })
  const route = nav.route
  const mainRef = useRef<HTMLElement>(null)
  const { conn, api } = useEngine()
  const auth = conn?.auth
  useEffect(() => {
    if (auth) noteAuthState(auth)
  }, [auth])
  const { items, loaded } = useInboxState()
  const [store] = useState(() => createPaneStore(localStore()))
  const pane = useSyncExternalStore(store.subscribe, store.getState)
  // The inbox item shown in place of the inbox list (null: the list). Opening an item (brief row, notification)
  // selects it; reaching inbox any other way (sidebar, brief "open") shows the list.
  const [homeItem, setHomeItem] = useState<string | null>(null)
  // The rail picks a section: it deselects the active tab so the section page shows in the content area.
  const navigate = useCallback((r: Route) => {
    // The old Kanban page is now Tasks in the Board view; Usage moved into Settings.
    if (r === 'kanban') {
      try {
        localStorage.setItem('nisso.tasks.view', 'board')
      } catch {
        /* storage unavailable: Tasks opens in its remembered view */
      }
      r = 'tasks'
    } else if (r === 'usage') {
      setSettingsSection('usage')
      r = 'settings'
    }
    // All conversations without a bot context (Cmd+K, a plain link) shows all bots, not the last-opened one.
    setNav((n) => ({ ...n, route: r, ...(r === 'sessions' || r === 'bots' ? { bot: undefined, botSection: undefined, botHome: false } : {}) }))
    if (r === 'inbox') setHomeItem(null)
    store.deselect()
  }, [store])
  // Only the pages of projects have an address.
  const hash = projectHash(nav)
  useEffect(() => {
    if (window.location.hash !== hash && (hash || parseProjectHash(window.location.hash))) window.history.replaceState(null, '', hash || window.location.pathname + window.location.search)
  }, [hash])
  useEffect(() => {
    const onHash = () => {
      const at = parseProjectHash(window.location.hash)
      if (!at) return
      setNav((n) => ({ ...n, ...at }))
      store.deselect()
    }
    window.addEventListener('hashchange', onHash)
    return () => window.removeEventListener('hashchange', onHash)
  }, [store])
  // An item of another machine opens there: the VPS's page comes to the front, or on that page the Mac's own window.
  const home = useHomeView()
  const { shared: isShared, vpsShown, vpsUp, showVps, setWantVps } = home
  const goThere = useCallback(
    (key: string): boolean => {
      const there = readOtherKey(key)
      if (!there) return false
      if (isVpsView()) window.nissoHost?.openThere?.(there.key)
      else {
        void Promise.resolve(window.nisso.homebaseGuestOpen(there.key)).catch(() => undefined)
        if (vpsUp === false) setWantVps(true)
        else showVps(true)
      }
      return true
    },
    [vpsUp, showVps, setWantVps]
  )
  const selectItem = useCallback((key: string | null) => void ((key !== null && goThere(key)) || setHomeItem(key)), [goThere])
  const all = useAllItems(items)
  const openItem = useCallback(
    (key: string) => {
      if (goThere(key)) return
      // A row of the other machine's lists of this one's work.
      const work = readOpenKey(key)
      if (work?.kind === 'session') return store.open({ kind: 'chat', sessionId: work.id, profile: work.of, title: translateLive('pane.chatTitle') }, { inPlace: true })
      if (work) return store.open({ kind: 'task', board: work.of, taskId: work.id, title: translateLive('pane.taskTitle') })
      setHomeItem(key)
      setNav((n) => ({ ...n, route: 'inbox' }))
      store.deselect()
    },
    [store, goThere]
  )

  // An item resolved/dismissed elsewhere closes its tab; on start this also drops restored tabs of gone items.
  useEffect(() => {
    if (!loaded) return
    const keys = new Set(items.map((i) => i.key))
    store.closeWhere((t) => t.kind === 'item' && !keys.has(t.itemKey))
  }, [items, loaded, store])

  const activeTab: PaneTab | null = useMemo(() => pane.tabs.find((t) => t.id === pane.active) ?? null, [pane])

  // Unread replies: the shown chat is seen; a reply finishing in any other open session marks it unread.
  useEffect(() => {
    const u = unreadStore()
    for (const t of pane.tabs) if (t.kind === 'chat') u.noteProfile(t.sessionId, t.profile)
    u.setViewing(activeTab?.kind === 'chat' ? activeTab.sessionId : null)
  }, [pane.tabs, activeTab])
  useEffect(
    () =>
      window.nisso?.onChatEvent?.((e) => {
        if (e.type === 'message.complete' && e.storedId) unreadStore().noteReply(e.storedId)
      }),
    []
  )

  // The conversations of a host that was taken off this machine close.
  const guest = useGuestConnections()
  const [section] = useSettingsSection()
  const mayJoin = useSharingAvailable()
  useEffect(() => {
    if (!guest.loaded) return
    const ids = new Set(guest.list.map((c) => c.id))
    const gone = (id: string) => isRemote(id) && !ids.has(parseRemote(id)?.connection ?? '')
    unreadStore().forget(gone)
    store.closeWhere((t) => t.kind === 'chat' && gone(t.profile))
  }, [guest, store])

  const host = useMemo<PaneHost>(
    () => ({
      openItem,
      openTask: (board, taskId) => {
        store.open({ kind: 'task', board, taskId, title: translateLive('pane.taskTitle') })
      },
      open: (tab, opts) => {
        store.open(tab, opts)
      },
      close: (tabId) => {
        const id = tabId ?? activeTab?.id
        if (id) store.close(id)
      },
      selectedKey: homeItem
    }),
    [openItem, store, activeTab, homeItem]
  )

  const tabCtx = useMemo<TabContext>(() => ({ items, close: store.close, retitle: store.retitle, retarget: store.retarget, repath: store.repath, giveTo: store.giveTo }), [items, store])

  const navValue = useMemo<Nav>(
    () => ({
      ...nav,
      navigate,
      // A conversation opens (or focuses) as a chat tab; an empty id is a new conversation.
      openSession: (storedId, profile = 'default', draft, send, start) => {
        store.open({ kind: 'chat', sessionId: storedId, profile, title: storedId ? translateLive('pane.chatTitle') : translateLive('sessions.new'), ...(draft ? { draft } : {}), ...(send && (draft || start?.files?.length) ? { send: true, ...(start ? { start } : {}) } : start?.project ? { start: { project: start.project } } : {}) }, { inPlace: true })
      },
      openBotHome: (name) => {
        store.deselect()
        setNav((n) => ({ ...n, route: 'bots', bot: name, botSection: undefined, botHome: true }))
      },
      // This switches the content to a section page, so the active tab is deselected to reveal it.
      openBot: (name, section) => {
        store.deselect()
        setNav((n) => ({ ...n, route: 'bots', bot: name, botSection: section, botHome: false }))
      },
      openSessions: (name) => {
        store.deselect()
        setNav((n) => ({ ...n, route: 'sessions', bot: name }))
      },
      openProject: (id, tab = 'overview') => {
        store.deselect()
        setNav((n) => ({ ...n, route: 'project', project: id, projectTab: tab }))
      },
      consumeReveal: () => setNav((n) => (n.reveal ? { ...n, reveal: undefined } : n)),
      openFile: (path, o) => {
        store.deselect()
        setNav((n) => ({ ...n, route: 'files', reveal: { path, n: ++revealSeq, ...o } }))
      }
    }),
    [nav, navigate, store]
  )

  // Main's dev-only NISSO_OPEN_FILE hook (main/index.ts) opens files through this event. Only page
  // code can dispatch it, and opening a file tab is something page code can do anyway. Not in a production build.
  useEffect(() => {
    if (!import.meta.env.DEV) return
    const onOpen = (e: Event) => {
      const d = (e as CustomEvent<{ path?: unknown }>).detail
      if (typeof d?.path !== 'string') return
      store.open({ kind: 'file', path: d.path, title: d.path.split('/').filter(Boolean).pop() ?? d.path })
    }
    window.addEventListener('nisso:dev-open-file', onOpen)
    return () => window.removeEventListener('nisso:dev-open-file', onOpen)
  }, [store])

  // The VPS's page covers this window: what is this Mac's own shows without it.
  const uncover = useCallback(() => void (isShared && vpsShown && !isVpsView() && showVps(false)), [isShared, vpsShown, showVps])
  const openFromMain = useCallback((key: string) => {
    if (!readOtherKey(key)) uncover()
    openItem(key)
  }, [openItem, uncover])
  useEffect(() => api.onOpenItem(openFromMain), [api, openFromMain])
  // The small windows at the side of the screen open what is too much for them here.
  const openSessionFromMain = navValue.openSession
  useEffect(
    () =>
      api.onEdgeTarget?.((x) => {
        if (x.kind === 'item') return openFromMain(x.key)
        uncover()
        if (x.kind === 'session') openSessionFromMain(x.id, x.profile)
        else if (x.kind === 'task') host.openTask(x.board, x.taskId)
        else host.open({ kind: 'file', path: x.path, title: x.path.split('/').filter(Boolean).pop() ?? x.path })
      }),
    [api, openFromMain, uncover, openSessionFromMain, host]
  )
  useEffect(() => api.onOpenHome(() => navigate('home')), [api, navigate])

  const [wizard, setWizard] = useState<'loading' | 'open' | 'closed'>('loading')
  useEffect(() => {
    let live = true
    Promise.resolve()
      .then(() => window.nisso?.getAppPrefs?.())
      .then((p) => live && setWizard(p && isWizardStatus(p.onboardingStatus) ? 'open' : 'closed'))
      .catch(() => live && setWizard('closed'))
    // Run the setup again (Settings) pushes an in-progress state.
    const off = window.nisso?.onOnboardingState?.((st) => {
      if (live && isWizardStatus(st?.status)) setWizard('open')
    })
    return () => {
      live = false
      off?.()
    }
  }, [])
  // The first-task step leaves the chat to open (once) in sessionStorage; '' is a new chat with the main bot.
  const openSession = navValue.openSession
  const closeWizard = useCallback(() => {
    setWizard('closed')
    let id: string | null = null
    try {
      id = sessionStorage.getItem(OPEN_SESSION_KEY)
      sessionStorage.removeItem(OPEN_SESSION_KEY)
    } catch {
      /* storage unavailable: the app opens on Home */
    }
    if (id !== null) openSession(id)
  }, [openSession])

  // 28: the first-run wizard replaces the whole window, before the login screen. Only a loaded, not-done status opens
  // it: prefs that fail to load (startup fallback) show the shell, so an existing install never lands in the wizard.
  if (wizard === 'loading') return <div className="app" />
  if (wizard === 'open')
    return (
      <>
        <Onboarding onDone={closeWizard} />
        <ImportHost />
      </>
    )
  if (!conn) return <div className="app" />
  // A bot that another machine lent needs no engine here: one on screen stays, and one can be opened.
  const lentShown = activeTab ? activeTab.kind === 'chat' && isRemote(activeTab.profile) : pane.page && route === 'bots' && !!nav.bot && isRemote(nav.bot)
  // Nor does the page where an invite is pasted.
  const joinShown = pane.page && route === 'settings' && section === 'sharing' && (mayJoin || guest.list.length > 0)
  if (conn.server === 'up' && conn.auth === 'signed-out' && !lentShown && !joinShown)
    return (
      <LoginScreen onLogin={() => api.login()}>
        {guest.list.some((c) => c.state !== 'joining') ? (
          <NavProvider value={navValue}>
            <nav className="sb gs-login" aria-labelledby="gs-login-title">
              <h2 id="gs-login-title" className="gs-login-title">
                {translateLive('guest.login')}
              </h2>
              <HostGroups />
            </nav>
            <GuestToolStack />
          </NavProvider>
        ) : (
          mayJoin && (
            <button
              type="button"
              className="btn-ghost"
              onClick={() => {
                openJoin()
                openSettings(navValue, 'sharing')
              }}
            >
              {translateLive('guest.paste')}
            </button>
          )
        )}
      </LoginScreen>
    )

  const banner =
    conn.server === 'down' ? (
      <ConnectionBanner onRestart={() => api.restartServer()} />
    ) : conn.feed === 'down' ? (
      <FeedNotice />
    ) : null
  const flush = activeTab !== null || route === 'bots' || route === 'files' || route === 'settings' || route === 'inbox' || route === 'cron' || route === 'apps' || route === 'tasks' || route === 'projects' || route === 'project'
  return (
    <PaneStoreProvider value={store}>
    <PaneHostProvider value={host}>
      <NavProvider value={navValue}>
      <div className="app">
        <GuestStrip onMoveBack={() => openSettings(navValue, 'homebase')} />
        <BotCreateHost />
        <ProjectDialogHost />
        <QuickSearchHost />
        {isOnMac() && <ImportHost />}
        <GuestToolStack />
        {isOnMac() && <VpsSetupCard />}
        <KeptDictation />
        <VpsShell />
        <div className="app-own" inert={onVps} style={onVps ? { visibility: 'hidden' } : undefined}>
        <SessionSidebar route={route} onNavigate={navigate} badge={badgeCount(all)} items={items} />
        <div className="app-right">
          <TopTabs contentRef={mainRef} />
          <main className={flush ? 'main main-flush' : 'main'} ref={mainRef}>
            {!isMobile() && <MachineStrip />}
            {banner}
            {isOnMac() && <UpdateBanner />}
            {isOnMac() && <ImportBanner />}
            {!pane.page && pane.columns.length > 1 ? (
              <PaneColumns renderTab={(t) => renderTab(t, tabCtx)} />
            ) : activeTab ? (
              // keyed by tab id: a crashed tab recovers when the user switches to another and back
              <div className="tab-body">
                <ErrorBoundary key={activeTab.id}>{renderTab(activeTab, tabCtx)}</ErrorBoundary>
              </div>
            ) : (
              // keyed by route: a crashed page recovers when the user navigates away
              <ErrorBoundary key={route}>
                {route === 'home' ? <Home items={all} server={conn.server} onSelect={selectItem} /> : route === 'inbox' ? <InboxPage items={all} selectedKey={homeItem} onSelect={selectItem} /> : route === 'tasks' ? <Tasks server={conn.server} /> : route === 'bots' ? <Bots /> : route === 'files' ? <Files /> : route === 'cron' ? <Cron /> : route === 'settings' ? <SettingsPage /> : route === 'apps' ? <PublishedAppsPage /> : route === 'sessions' ? <SessionsPage /> : route === 'profile' ? <Profile /> : route === 'projects' ? <ProjectsPage /> : route === 'project' ? <ProjectPage key={nav.project} /> : <h1 className="page-title">{ROUTE_LABELS[route]}</h1>}
              </ErrorBoundary>
            )}
          </main>
        </div>
        </div>
      </div>
      </NavProvider>
    </PaneHostProvider>
    </PaneStoreProvider>
  )
}
