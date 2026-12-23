import { createAdmin } from './admin/admin'
import { StateFile } from './state-file'
import { createOtherNews } from './inbox/other-news'
import { otherMachines } from './homebase/other-machines'
import { currentGuestView } from './homebase/guest-window'
import { allItems, othersAsItems, type OtherMachine } from '../shared/machines-inbox'
import { join } from 'node:path'
import { broadcaster } from './broadcast-electron'
import { app, BrowserWindow, Menu, nativeImage, Notification, powerMonitor, Tray, type MenuItemConstructorOptions } from 'electron'
import { IPC } from '../shared/ipc'
import { createBoardChangeNotifier } from './board-changes'
import { wireBackground } from './background-wiring'
import { ChatSocket } from './chat/socket'
import { CronPoller } from './inbox/cron-poller'
import { StuckPoller } from './inbox/stuck-poller'
import { LedgerWatcher } from './skills/ledger-watcher'
import { ReportWaker } from './inbox/report-waker'
import { InboxTimers } from './inbox/timers'
import { fetchStuckTasks, fetchTaskCreator } from './home'
import { KanbanFeed } from './inbox/kanban-feed'
import type { InboxStore } from './inbox/store'
import { failedJobs } from '../shared/cron-status'
import type { ModelProviderOption } from '../shared/admin'
import type { InboxItem } from '../shared/inbox'
import { pickPlan, type UsageLevel } from '../shared/usage'
import type { AuthManager } from './engine-api/auth'
import { watchImportEnd } from './importer/notice'
import { MorningBrief } from './morning-brief'
import { createNotifyFanout } from './notify-fanout'
import { badgeCount, planNotifications, trayEntries, whoOf, type PlannedNotification } from './notify-policy'
import { itemTitle } from '../shared/inbox'
import { onLanguageChanged, tMain } from './i18n'
import { configureLoginItemOnce } from './prefs'
import { loginItemAvailable, type Services } from './services'
import { trayLabels } from './tray-labels'
import { trayPngs } from './tray-icon'
import { trayUsage, usageBarPng } from './tray-usage'
import { currentEngine } from './engine/current'

/** The engine refreshes its usage cache after a read, so the second look comes soon. */
const USAGE_FIRST_RETRY_MS = 20_000
const USAGE_POLL_MS = 120_000
const REFRESH_MS = 60_000 // done/cron items age out of the badge after 24 h
const MAX_LIVE_NOTIFICATIONS = 50

export interface WindowControl {
  /** Shows and focuses the main window, creating it if needed. */
  showWindow(): BrowserWindow
}

/** Show the window, then send it `channel`. */
export function openWith(win: WindowControl, channel: string, ...args: unknown[]): void {
  const w = win.showWindow()
  const send = () => w.webContents.send(channel, ...args)
  if (w.webContents.isLoading()) w.webContents.once('did-finish-load', send)
  else send()
}

/** Show the window and ask the renderer to open `key` in the Pane (null: just Home). */
const openItem = (win: WindowControl, key: string | null): void => (key === null ? openWith(win, IPC.openHome) : openWith(win, IPC.openItem, key))

function trayImage(): Electron.NativeImage {
  const { x1, x2 } = trayPngs()
  const img = nativeImage.createFromBuffer(x1, { scaleFactor: 1 })
  img.addRepresentation({ scaleFactor: 2, dataURL: `data:image/png;base64,${x2.toString('base64')}` })
  img.setTemplateImage(true)
  return img
}

function usageBar(pct: number, level: UsageLevel): Electron.NativeImage {
  const img = nativeImage.createFromBuffer(usageBarPng(pct, level, 1), { scaleFactor: 1 })
  img.addRepresentation({ scaleFactor: 2, dataURL: `data:image/png;base64,${usageBarPng(pct, level, 2).toString('base64')}` })
  if (level === 'ok') img.setTemplateImage(true)
  return img
}

/** The other machines' part of the lists (homebase/other-machines.ts). */
const withOthers = (own: InboxItem[]): InboxItem[] => allItems(own, otherMachines()?.list() ?? [])

/** Tray, dock badge and their refresh on the inbox changes. `readPlan`: the subscription whose usage the menu shows. */
export function attach(store: InboxStore, auth: AuthManager, win: WindowControl, readPlan?: () => Promise<ModelProviderOption | null>): () => void {
  const tray = new Tray(trayImage())
  tray.setToolTip('Nisso')
  let plan: ModelProviderOption | null = null

  const refresh = () => {
    const items = withOthers(store.items())
    const { count, top } = trayEntries(items)
    const entries: MenuItemConstructorOptions[] = top.map((i) => ({
      label: `${whoOf(i)} · ${itemTitle(i, (k, o) => tMain(k, o))}`,
      click: () => openItem(win, i.key)
    }))
    const l = trayLabels(count)
    const usage = trayUsage(plan)
    const usageEntries: MenuItemConstructorOptions[] = usage
      ? [
          { type: 'separator' },
          { label: usage.title, enabled: false },
          // Enabled, so macOS does not grey them out; a click opens the app.
          ...usage.rows.map((r) => ({ label: r.label, icon: usageBar(r.pct, r.level), click: () => void win.showWindow() }))
        ]
      : []
    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: l.open, click: () => void win.showWindow() },
        { type: 'separator' },
        { label: l.needsYou, enabled: false },
        ...entries,
        ...usageEntries,
        { type: 'separator' },
        { label: l.signOut, enabled: auth.state !== 'signed-out', click: () => auth.signOut() },
        { label: l.quit, click: () => app.quit() }
      ])
    )
    const n = badgeCount(items)
    app.dock?.setBadge(n > 0 ? String(n) : '')
  }

  let live = true
  const readUsage = () => {
    if (!readPlan || auth.state !== 'signed-in') return
    readPlan().then(
      (p) => {
        if (!live) return
        plan = p
        refresh()
      },
      () => {
        /* keep the last reading; the server may be restarting */
      }
    )
  }
  const onAuth = () => {
    if (auth.state === 'signed-out') plan = null
    refresh()
    readUsage()
  }

  refresh()
  readUsage()
  const usageFirst = setTimeout(readUsage, USAGE_FIRST_RETRY_MS)
  const usageTimer = setInterval(readUsage, USAGE_POLL_MS)
  store.on('changed', refresh)
  const machines = otherMachines()
  machines?.on('changed', refresh)
  auth.on('state', onAuth)
  const timer = setInterval(refresh, REFRESH_MS)
  const offLanguage = onLanguageChanged(refresh)
  return () => {
    live = false
    clearTimeout(usageFirst)
    clearInterval(usageTimer)
    clearInterval(timer)
    offLanguage()
    store.off('changed', refresh)
    machines?.off('changed', refresh)
    auth.off('state', onAuth)
    tray.destroy()
  }
}

// Set by startMobile (it runs after startBackground), so the notify closure reads it lazily.
let phoneNotify: ((plans: PlannedNotification[]) => void | Promise<void>) | null = null
export function setPhoneNotify(fn: ((plans: PlannedNotification[]) => void | Promise<void>) | null): void {
  phoneNotify = fn
}

// Keep references: a garbage-collected Notification loses its click handler.
const live = new Set<Notification>()
function showOne(title: string, body: string, onClick: () => void): void {
  const n = new Notification({ title, body, silent: false })
  live.add(n)
  // Bounded: drop the oldest reference (Sets iterate in insertion order).
  if (live.size > MAX_LIVE_NOTIFICATIONS) live.delete(live.values().next().value!)
  n.on('click', () => {
    live.delete(n)
    onClick()
  })
  n.on('close', () => live.delete(n))
  n.show()
}

/** A phone was paired: told on this Mac, also when it runs no background of its own. */
export function showPhonePaired(prefs: Pick<Services['prefs'], 'get'>, win: WindowControl, name: string): void {
  if (!prefs.get().notificationsEnabled || !Notification.isSupported()) return
  showOne(tMain('notify.phonePaired.title', { name }), tMain('notify.phonePaired.body'), () => void win.showWindow())
}

/** Wires feed/poller -> notifications, tray, dock badge and the login item. */
export function startBackground(s: Services, win: WindowControl, opts: { timers?: boolean } = {}): () => void {
  // Shared with the Settings tab (setAppPrefs): one instance, so a toggle applies to the next notification.
  const prefs = s.prefs
  const isDev = !app.isPackaged || !!process.env.ELECTRON_RENDERER_URL
  // A build run from its release folder (not installed in /Applications) never registers itself.
  configureLoginItemOnce(prefs, !loginItemAvailable(), (o) => app.setLoginItemSettings(o))
  // 30: a guest or a conflicting home keeps the tray and the badge, but runs no feed, pollers or timers.
  if (opts.timers === false) return attach(s.inbox, s.auth, win)

  const showMac = (plans: PlannedNotification[]) => {
    for (const { title, body, key } of plans) showOne(title, body, () => openItem(win, key))
  }
  const macEnabled = () => prefs.get().notificationsEnabled && Notification.isSupported()
  // On this Mac only: the phone cannot show the result.
  const offImport = s.importer && watchImportEnd(s.importer.run, () => {
    if (macEnabled()) showOne(tMain('notify.importDone.title'), tMain('notify.importDone.body'), () => openWith(win, IPC.openImport))
  })
  const notify = createNotifyFanout({
    phone: () => phoneNotify,
    macEnabled,
    showMac
  })

  // Dev diagnostics: chat connection state on the main stdout (subscribed before the socket starts).
  // Sessions the app's own chat touched: a skill learned there already showed up as a card in the conversation.
  const chatSessions = new Set<string>()
  const noteChat = (e: { storedId: string }) => chatSessions.add(e.storedId)
  s.chat.on('event', noteChat)
  const logChat = (st: string) => console.log(`[chat] status: ${st}`)
  if (isDev) s.chat.on('status', logChat)
  const creatorOf = (board: string, taskId: string) => fetchTaskCreator(s.http, board, taskId)
  void s.projects.syncEngine()
  const wiring = wireBackground({
    auth: s.auth,
    http: s.http,
    store: s.inbox,
    createFeed: (getCursor, onAuthRejected) => new KanbanFeed(s.baseUrl, s.http, getCursor, { onAuthRejected }),
    createPoller: () => new CronPoller(s.http, s.inbox).on('polled', () => void s.projects.syncEngine()),
    createStuckPoller: () => new StuckPoller(() => fetchStuckTasks(s.http, { strict: true }), s.inbox, undefined, creatorOf),
    createSkillWatcher: () => new LedgerWatcher({ root: currentEngine().home(), store: s.inbox, isChatSession: (id) => chatSessions.has(id) }),
    createTimers: (release) => new InboxTimers(s.inbox, notify, undefined, release),
    createReportWaker: () => new ReportWaker(s.http, (id, profile) => s.chat.wake(id, profile)),
    notify,
    createChatSocket: (onAuthRejected) => new ChatSocket(s.baseUrl, s.http, { onAuthRejected }),
    chat: s.chat,
    onFeedHealth: (h) => s.connection.setFeed(h)
  })
  // Only here: the VPS tells the phones itself. Not while the owner looks at its page, which shows them.
  const newThere = createOtherNews(new StateFile(join(app.getPath('userData'), 'other-machines.json')))
  const onOthers = (list: OtherMachine[]): void => {
    for (const m of list) {
      const items = newThere(m.id, othersAsItems(s.inbox.items(), [m]))
      if (items.length && macEnabled() && !(currentGuestView()?.visible() && BrowserWindow.getFocusedWindow())) showMac(planNotifications(items))
    }
  }
  const machines = otherMachines()
  machines?.on('changed', onOthers)
  const online = () => s.connection.state.server === 'up' && s.connection.state.auth === 'signed-in'
  const morning = new MorningBrief({
    items: () => s.inbox.items(),
    briefTime: () => prefs.get().briefTime,
    wasNotified: (k) => s.inbox.wasNotified(k),
    markNotified: (k) => s.inbox.markNotified(k),
    notify,
    ready: () => wiring.ready(),
    // The same "still failing" definition as the card and the phone strip; unknown when the fetch fails.
    failingJobs: () => s.cron.cronJobs('all').then((jobs) => failedJobs(jobs).length).catch(() => null)
  })
  // One-off per run: done/failed items of bots' own sub-tasks, from before they were kept out of the inbox.
  let purged = false
  const purgeBotTasks = () => {
    if (purged || !online()) return
    purged = true
    void s.inbox.purgeBotTasks(creatorOf).then((n) => {
      if (n) console.log(`[inbox] removed ${n} sub-task result(s) meant for the orchestrator`)
    })
  }
  s.connection.on('state', purgeBotTasks)
  purgeBotTasks()
  // A wake: the feed and the pollers are stale until they have caught up again.
  const onResume = () => void wiring.refresh()
  powerMonitor.on('resume', onResume)
  morning.start()
  const onAskItems = (items: InboxItem[]) => notify(planNotifications(items))
  s.asks.on('items', onAskItems)
  s.proposals.on('items', onAskItems)
  const offJoin = s.sharingHost?.onJoin(onAskItems)
  const boardChanges = createBoardChangeNotifier((slug) => broadcaster.send(IPC.boardChanged, slug))
  s.projects.on('board', wiring.boardMade)
  const offFeed = wiring.onFeedEvents((board, events) => boardChanges.changed(board, events.length))
  const admin = createAdmin(s.http)
  const detach = attach(s.inbox, s.auth, win, () => admin.modelOptions('default').then((o) => pickPlan(o.providers)))
  return () => {
    morning.stop()
    s.connection.off('state', purgeBotTasks)
    powerMonitor.off('resume', onResume)
    offFeed()
    s.projects.off('board', wiring.boardMade)
    offJoin?.()
    offImport?.()
    machines?.off('changed', onOthers)
    s.chat.off('status', logChat)
    s.chat.off('event', noteChat)
    boardChanges.dispose()
    wiring.stop()
    s.asks.off('items', onAskItems)
    s.proposals.off('items', onAskItems)
    detach()
  }
}
