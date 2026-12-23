import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import { badgeCount } from '../../shared/inbox'
import { createPaneStore, PaneStoreProvider } from '../pane/store'
import { useT } from '../i18n/I18nProvider'
import { useEngine } from '../hooks/useEngine'
import { usePrimaryBot } from '../hooks/usePrimaryBot'
import { useInboxState } from '../hooks/useInbox'
import type { Route } from '../shell/routes'
import { NavProvider, type Nav } from '../shell/Nav'
import { PaneHostProvider, type PaneHost } from '../shell/PaneHost'
import type { createBridgeClient } from '../../shared/bridge/client'
import { MobileBanner } from './MobileBanner'
import { BackBar } from './BackBar'
import { isHosted } from './platform'
import { setFirstMessage } from './firstMessage'
import { MoreScreen } from './MoreScreen'
import { PairScreen, ViewPairScreen } from './PairScreen'
import { resyncPush, syncAppBadge } from './push-client'
import { ResumeKeyProvider } from './resume'
import { DocScreen } from './docs/DocScreen'
import { goBack, isRoot, parseDocEmbed, parseHash, projectsRoute, pushRoute, toHash, type MobileRoute, type MoreSection } from './routes'
import { refreshProjects } from '../projects/useProjects'
import { ProjectSheetHost } from './projects/ProjectSheet'
import { SheetsProvider, SheetStack, useSheets } from './Sheet'
import { TabBar } from './TabBar'
import { KeptDictation } from '../dictation/KeptDictation'
import { Toast } from './toast'
import './mobile.css'

export type Bridge = ReturnType<typeof createBridgeClient>

const TAB_LABEL_KEYS: Record<MobileRoute['tab'], string> = {
  home: 'shell.routes.home',
  inbox: 'shell.routes.inbox',
  chat: 'mobile.tabs.chat',
  bots: 'mobile.tabs.team',
  more: 'mobile.tabs.tools'
}
const MORE_OF: Partial<Record<Route, MoreSection>> = { projects: 'projects', kanban: 'kanban', tasks: 'kanban', cron: 'cron', files: 'files', settings: 'settings' }
const baseName = (p: string): string => p.split('/').filter(Boolean).pop() ?? p
const NAV_ROUTE: Record<MobileRoute['tab'], Route> = { home: 'home', inbox: 'inbox', chat: 'sessions', bots: 'bots', more: 'settings' }

function useRawHash(): string {
  const [hash, setHash] = useState(() => window.location.hash)
  useEffect(() => {
    const on = (): void => setHash(window.location.hash)
    window.addEventListener('hashchange', on)
    return () => window.removeEventListener('hashchange', on)
  }, [])
  return hash
}

function useHash(): MobileRoute {
  const hash = useRawHash()
  return useMemo(() => parseHash(hash), [hash])
}

/** A normal startup is 'down' for a moment; only this much continuous 'down' shows the banner. */
export const LINK_DOWN_GRACE_MS = 1500

/**
 * `shown`: the link as the banner shows it, 'down' only after LINK_DOWN_GRACE_MS of continuous 'down'.
 * `everUp`: the link has been 'up' at least once; the chat bodies wait for it so they open once, not twice.
 * `epoch`: bumps on every 'down' -> 'up' after a previous 'up' (a new socket whose hello the Mac accepted). The chat screen takes it as
 * its `key`, so it reopens its session under the new socket's claim. Every resume reconnects, so this covers both
 * a return to the foreground and a network blip while visible.
 */
function useLink(client: Bridge): { shown: 'up' | 'down'; epoch: number; everUp: boolean } {
  const [shown, setShown] = useState<'up' | 'down'>('up')
  const [epoch, setEpoch] = useState(0)
  const [everUp, setEverUp] = useState(false)
  useEffect(() => {
    let prev: 'up' | 'down' | null = null
    let seenUp = false
    let timer: ReturnType<typeof setTimeout> | null = null
    const clear = (): void => {
      if (timer) clearTimeout(timer)
      timer = null
    }
    // onLink reports the current state at once, so a link that never came up still shows the banner.
    const off = client.onLink((s) => {
      const wasDown = prev === 'down'
      prev = s
      if (s === 'up') {
        clear()
        setShown('up')
        // The first 'up' of a cold start is not a reconnect: only a 'down' -> 'up' after an earlier 'up' bumps.
        if (wasDown && seenUp) setEpoch((n) => n + 1)
        seenUp = true
        setEverUp(true)
      } else if (!timer) {
        timer = setTimeout(() => {
          timer = null
          setShown('down')
        }, LINK_DOWN_GRACE_MS)
      }
    })
    return () => {
      clear()
      off()
    }
  }, [client])
  return { shown, epoch, everUp }
}

export interface MobileScreens {
  home?: (link: 'up' | 'down') => ReactNode
  inbox?: (route: Extract<MobileRoute, { tab: 'inbox' }>) => ReactNode
  /** `resumeKey` bumps on every link reconnect; it is meant to be passed as `key` to the chat screen. */
  chat?: (route: Extract<MobileRoute, { tab: 'chat' }>, resumeKey: number) => ReactNode
  bots?: (route: Extract<MobileRoute, { tab: 'bots' }>, resumeKey: number) => ReactNode
  /** The body of a More section (the menu itself is the shell's); null/undefined shows the placeholder. */
  more?: (route: Extract<MobileRoute, { tab: 'more' }>) => ReactNode
}

/** `view`: the Mac's own view of the VPS, which the Mac pairs. */
export function MobileApp({ bridge, screens, pairCode, view = false }: { bridge?: Bridge; screens?: MobileScreens; pairCode?: string; view?: boolean }) {
  const client = bridge ?? (window as unknown as { __nissoBridge: Bridge }).__nissoBridge
  const [paired, setPaired] = useState(() => client.paired())
  const embedded = parseDocEmbed(useRawHash())
  useEffect(() => {
    const on = (): void => setPaired(false)
    window.addEventListener('nisso:unauthorized', on)
    return () => window.removeEventListener('nisso:unauthorized', on)
  }, [])
  if (!paired) {
    // The app around it goes to its own pairing.
    if (isHosted()) return null
    if (view) return <ViewPairScreen />
    return (
      <PairScreen
        initialCode={pairCode}
        onPair={async (code, name) => {
          await client.pair(code, name)
          // A revoke deleted the Mac's subscription for the old device record: re-announce the one this phone still holds.
          if (typeof navigator !== 'undefined' && navigator.serviceWorker) void resyncPush(client, navigator.serviceWorker.ready)
          setPaired(true)
        }}
      />
    )
  }
  // The iPhone app's document screen: the writing surface alone, without the page's bars.
  if (embedded) return <DocScreen key={embedded} path={embedded} embed onLink={(cb) => client.onLink(cb)} />
  return <Shell client={client} screens={screens} />
}

function go(r: MobileRoute): void {
  window.location.hash = toHash(r)
}

function Shell({ client, screens }: { client: Bridge; screens?: MobileScreens }) {
  const { t } = useT()
  const route = useHash()
  const { items, loaded } = useInboxState()
  const count = badgeCount(items)
  // Before the first inbox answer the count is unknown, not zero: do not wipe the icon badge yet.
  useEffect(() => {
    if (loaded && !isHosted()) syncAppBadge(count)
  }, [loaded, count])
  // A memory-only desktop store: components that call usePaneStore work, but nothing shows it.
  const paneStore = useMemo(() => createPaneStore(null), [])
  return (
    <PaneStoreProvider value={paneStore}>
      <SheetsProvider tabKey={route.tab} rootLabel={t(TAB_LABEL_KEYS[route.tab])} items={items}>
        <ShellBody client={client} screens={screens} route={route} badge={badgeCount(items)} />
      </SheetsProvider>
    </PaneStoreProvider>
  )
}

function ShellBody({ client, screens, route, badge }: { client: Bridge; screens?: MobileScreens; route: MobileRoute; badge: number }) {
  const { t } = useT()
  const { conn, api } = useEngine()
  const sheets = useSheets()
  const { shown: link, epoch: resumeKey, everUp } = useLink(client)

  // What changed while the computer was not reached.
  useEffect(() => {
    if (resumeKey) void refreshProjects()
  }, [resumeKey])

  const nav = useMemo<Nav>(
    () => ({
      route: NAV_ROUTE[route.tab],
      navigate: (r) => {
        const section = MORE_OF[r]
        if (r === 'inbox' || r === 'home' || r === 'bots') go({ tab: r })
        else if (r === 'sessions') pushRoute({ tab: 'chat' })
        else if (section) pushRoute({ tab: 'more', section })
        else go({ tab: 'more' })
      },
      openSession: (id, profile = 'default', draft, send, start) => {
        setFirstMessage(!id && (draft || start) ? { profile, text: draft ?? '', send: !!send, start } : null)
        // A project picked for a conversation still to be written stays in the address, where a reload finds it.
        pushRoute({ tab: 'chat', profile, session: id || undefined, ...(!id && !send && start?.project && { project: start.project }) })
      },
      openBot: (name) => pushRoute({ tab: 'bots', bot: name }),
      openProject: (id, tab = 'overview') => pushRoute(tab === 'overview' ? projectsRoute(id) : projectsRoute(id, tab)),
      openFile: (path) => sheets.open({ kind: 'file', path, title: baseName(path) }),
      consumeReveal: () => {}
    }),
    [route.tab, sheets]
  )
  const selectedKey = route.tab === 'inbox' ? (route.item ?? null) : null
  const host = useMemo<PaneHost>(
    () => ({
      openItem: (key) => pushRoute({ tab: 'inbox', item: key }),
      openTask: (board, taskId) => sheets.open({ kind: 'task', board, taskId, title: taskId }),
      open: (tab) => {
        if (tab.kind === 'chat') pushRoute({ tab: 'chat', profile: tab.profile, session: tab.sessionId || undefined })
        else if (tab.kind === 'item') pushRoute({ tab: 'inbox', item: tab.itemKey })
        else sheets.open(tab)
      },
      close: () => window.history.back(),
      selectedKey
    }),
    [selectedKey, sheets]
  )
  // A message started on Home belongs to the conversation opened with it, never to a later one.
  const newChat = route.tab === 'chat' && !!route.profile && !route.session
  useEffect(() => {
    if (!newChat) setFirstMessage(null)
  }, [newChat])
  const root = isRoot(route)
  const primaryBot = usePrimaryBot()
  const select = useCallback((tab: MobileRoute['tab']) => go({ tab } as MobileRoute), [])

  let body: ReactNode
  const connecting = (
    <>
      <BackBar label={t('mobile.back')} onBack={() => goBack({ tab: 'home' })} />
      <p className="m-muted">{t('mobile.connecting')}</p>
    </>
  )
  if (!everUp && (route.tab === 'chat' || (route.tab === 'bots' && route.session !== undefined))) body = connecting
  else if (route.tab === 'home') body = screens?.home?.(link) ?? <h1 className="m-title">{t('shell.routes.home')}</h1>
  else if (route.tab === 'inbox') body = screens?.inbox?.(route) ?? <h1 className="m-title">{t('shell.routes.inbox')}</h1>
  else if (route.tab === 'chat') body = screens?.chat?.(route, resumeKey) ?? <h1 className="m-title">{t('mobile.tabs.chat')}</h1>
  else if (route.tab === 'more') body = <MoreScreen route={route} renderSection={screens?.more} />
  else {
    const screen = screens?.bots?.(route, resumeKey)
    body = screen ?? (
      <>
        <h1 className="m-title">{t(TAB_LABEL_KEYS[route.tab])}</h1>
        <p className="m-muted">{t('mobile.placeholder')}</p>
      </>
    )
  }

  return (
    <NavProvider value={nav}>
      <PaneHostProvider value={host}>
        <ResumeKeyProvider value={resumeKey}>
          <div className="m-shell">
            <MobileBanner link={link} conn={conn} api={api} />
            <SheetStack />
            <main className={root ? 'm-content' : 'm-content m-content-full'}>{body}</main>
            <Toast />
            <KeptDictation />
            <ProjectSheetHost />
            {root && !isHosted() && <TabBar active={route.tab} badge={badge} onSelect={select} onNew={() => pushRoute({ tab: 'chat', profile: primaryBot })} />}
          </div>
        </ResumeKeyProvider>
      </PaneHostProvider>
    </NavProvider>
  )
}
