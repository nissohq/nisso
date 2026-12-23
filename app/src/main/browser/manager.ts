// The bots' browsers: one WebContentsView per tab on the profile's own persistent partition (`persist:<BOT_PARTITION_PREFIX><p>`),
// shown over the Browser panel's rectangle when the renderer asks, its debugger relayed to the engine (cdp-relay.ts).
// Security: views are created and their debuggers attached only here; the relay's target list is exactly these views,
// never a webContents the renderer (or anything else) names. DevTools are off (they would take the one debugger).
import { IDENTITY } from '../../shared/identity'
import { BOT_PARTITION_PREFIX } from '../../shared/legacy-names'
import crypto from 'node:crypto'
import path from 'node:path'
import type { BrowserWindow, Session, WebContents, WebContentsView } from 'electron'
import { MAX_TABS, type BrowserRect, type BrowserTab } from '../../shared/browser'
import { createEchoes, PERSON_INPUT, type Echoes } from './echo'
import type { RelayTargetInfo } from './cdp-relay'
import { CURSOR_SIZE, cursorPage } from './cursor'
import { watchPageDialogs, type PageDialogInfo, type PageDialogs } from './page-dialogs'
import { LocalizedError } from '../../shared/i18n/errors'

/** Granted as a normal profile has them; everything else is refused without a prompt. */
const GRANTED = new Set(['clipboard-sanitized-write', 'fullscreen'])
/** A window.open this soon after the owner's own press or key is his: a real popup window (a sign-in), not a tab. */
const GESTURE_MS = 1_000
const POPUP_SIZE = { width: 520, height: 680 }
const HIDDEN_SIZE = { width: 1280, height: 800 }
const CAPTURE_MS = 10_000
/** What the relay refuses while the owner drives: such a command means that the bot is at work on the page. */
const BOT_ACTS = /^(Input\.|Runtime\.(evaluate|callFunctionOn)$|Page\.(navigate|reload)$)/
const PROFILE = /^[A-Za-z0-9._-]{1,64}$/

/**
 * Page-session methods the bot never gets, whatever the hold: downloads only ever go to the bot's own folder
 * (will-download), so the page-level download switch (which would bypass will-download with any path) is refused, as is
 * any Browser.* / Target.* / browser-wide domain reaching the debugger.
 */
export function blockedMethod(method: string): boolean {
  if (method === 'Page.setDownloadBehavior' || method === 'Browser.setDownloadBehavior') return true
  return /^(Browser|Target|Tethering|SystemInfo|Tracing|IO)\./.test(method)
}

/** DOM.setFileInputFiles: only files from the bot's own downloads folder may be attached to an upload form. */
export function filesAllowed(files: unknown, downloadsDir: string): boolean {
  if (!Array.isArray(files)) return true // backendNodeId-only calls carry no paths
  const root = path.resolve(downloadsDir) + path.sep
  return files.every((f) => typeof f === 'string' && path.isAbsolute(f) && path.resolve(f).startsWith(root) && path.resolve(f) === path.normalize(f))
}

/** Only web pages: never file:, data:, chrome:, devtools: or the app's own schemes. */
export function allowedUrl(url: string): boolean {
  if (url === 'about:blank') return true
  try {
    const u = new URL(url)
    return u.protocol === 'http:' || u.protocol === 'https:'
  } catch {
    return false
  }
}

/** What the owner types in the address bar: a url, a bare host, or a search. */
export function addressToUrl(input: string): string {
  const t = input.trim()
  if (!t) return 'about:blank'
  if (/^https?:\/\//i.test(t) || t === 'about:blank') return t
  if (/^[^\s/]+\.[a-z]{2,}(?::\d+)?(\/\S*)?$/i.test(t) || /^(localhost|127\.0\.0\.1)(:\d+)?(\/\S*)?$/i.test(t)) return `https://${t}`.replace(/^https:\/\/(localhost|127\.0\.0\.1)/i, 'http://$1')
  return `https://www.google.com/search?q=${encodeURIComponent(t)}`
}

/** The app's own token: the package name or the product name, with its version. */
const APP_UA_TOKEN = new RegExp(`\\s+(?:${IDENTITY.name}|${IDENTITY.productName})/\\S+`, 'gi')

/** The session's user agent without the Electron and app tokens (sites treat those as bots or outdated). */
export function cleanUserAgent(ua: string): string {
  return ua
    .replace(/\s+Electron\/\S+/g, '')
    .replace(APP_UA_TOKEN, '')
    .trim()
}

export const partitionOf = (profile: string): string => `persist:${BOT_PARTITION_PREFIX}${profile}`

export interface ManagerDeps {
  createView(opts: { webPreferences: Electron.WebPreferences; webContents?: WebContents }): WebContentsView
  createPopup(opts: Electron.BrowserWindowConstructorOptions): BrowserWindow
  createParking(): BrowserWindow
  /** The app window, or null while there is none. */
  owner(): BrowserWindow | null
  fromPartition(partition: string): Session
  downloadsDir(profile: string): string
  /** The owner's own (non-echo) input in a view. */
  onPersonInput(profile: string): void
  /** Tabs, titles, loading, active tab, cursor or frozen picture changed. */
  onChange(profile: string): void
  /** CDP event of a tab's debugger, for the relay. */
  onEvent(profile: string, targetId: string, method: string, params: unknown): void
  onTarget(profile: string, kind: 'created' | 'changed' | 'destroyed', info: RelayTargetInfo): void
  /** Dev only: serve these hosts from local fixtures on the bot partitions (visual checks). */
  setupSession?(ses: Session): void
  /** Shows a page's alert or question to the owner, on the page they use themselves. */
  askDialog?(info: PageDialogInfo, signal: AbortSignal): Promise<boolean>
  log?(msg: string): void
  now?(): number
}

interface Entry {
  id: string
  view: WebContentsView | null
  popup: BrowserWindow | null
  contents: WebContents
  echoes: Echoes
  dialogs: PageDialogs
  visible: boolean
  personAt: number
  botInputAt: number
  /** The bot opened it: it closes when the bot is done (tidy.ts), unless the owner used it after the bot. */
  byBot: boolean
  /** The bot's last act on the page (not a read-only or setup command). */
  botAt: number
  window: BrowserWindow | null
}

interface Browser {
  profile: string
  tabs: Map<string, Entry>
  active: string | null
  cursor?: { x: number; y: number }
}

export class BrowserManager {
  private readonly browsers = new Map<string, Browser>()
  private readonly configured = new Set<string>()
  private panel: { profile: string; rect: BrowserRect } | null = null
  private frozen = new Map<string, string>()
  private readonly freezeSeq = new Map<string, number>()
  private parking: BrowserWindow | null = null
  /** Pages whose process ended under an open dialog: closing them would stop the app, so they stay, hidden and unused. */
  private readonly lost: Entry[] = []
  private cursorView: { view: WebContentsView; profile: string; window: BrowserWindow | null } | null = null
  private readonly cursorHidden = new Set<string>()
  private readonly now: () => number

  constructor(private readonly d: ManagerDeps) {
    this.now = d.now ?? Date.now
  }

  // ---- what the relay and the renderer see ----

  /** The relay's target list: the profile's own views, nothing else. */
  targets(profile: string): RelayTargetInfo[] {
    return [...(this.browsers.get(profile)?.tabs.values() ?? [])].map((e) => this.info(e))
  }

  tabs(profile: string): BrowserTab[] {
    const b = this.browsers.get(profile)
    if (!b) return []
    return [...b.tabs.values()].filter((e) => !e.popup).map((e) => ({
      id: e.id,
      title: safe(() => e.contents.getTitle(), '') || '',
      url: safe(() => e.contents.getURL(), '') || 'about:blank',
      loading: safe(() => e.contents.isLoading(), false),
      active: b.active === e.id
    }))
  }

  cursor(profile: string): { x: number; y: number } | undefined {
    return this.browsers.get(profile)?.cursor
  }

  frozenPicture(profile: string): string | undefined {
    return this.frozen.get(profile)
  }

  /** The bot cursor shows only while the bot drives (not while the owner holds the browser). */
  setCursorShown(profile: string, shown: boolean): void {
    if (shown === !this.cursorHidden.has(profile)) return
    if (shown) this.cursorHidden.delete(profile)
    else this.cursorHidden.add(profile)
    this.layout()
  }

  hasTab(profile: string, id: string): boolean {
    return !!this.browsers.get(profile)?.tabs.has(id)
  }

  // ---- panel ----

  /** The panel's rectangle (window coordinates) for this profile, or null: hidden. */
  attach(profile: string, rect: BrowserRect | null): void {
    if (rect && valid(rect)) this.panel = { profile, rect: round(rect) }
    else if (!rect && this.panel?.profile === profile) this.panel = null
    this.layout()
  }

  /** An HTML layer covers the panel: show a still picture of the page in place of the native view. */
  async freeze(profile: string, on: boolean): Promise<void> {
    if (!on) {
      if (this.frozen.delete(profile)) {
        this.layout()
        this.d.onChange(profile)
      }
      return
    }
    if (this.frozen.has(profile)) return
    this.frozen.set(profile, 'data:,')
    // Take the picture while the view is still shown, then hide it.
    const pic = await this.still(profile)
    if (!this.frozen.has(profile)) return
    this.frozen.set(profile, pic)
    this.layout()
    this.d.onChange(profile)
  }

  /** While frozen, the picture follows the active tab (another tab selected, a page loaded under the layer). */
  private refreeze(profile: string): void {
    if (!this.frozen.has(profile)) return
    const seq = (this.freezeSeq.get(profile) ?? 0) + 1
    this.freezeSeq.set(profile, seq)
    void this.still(profile).then((pic) => {
      if (!this.frozen.has(profile) || this.freezeSeq.get(profile) !== seq) return
      this.frozen.set(profile, pic)
      this.d.onChange(profile)
    })
  }

  private async still(profile: string): Promise<string> {
    const e = this.activeEntry(profile)
    if (!e) return 'data:,'
    try {
      if (e.visible) return `data:image/jpeg;base64,${(await e.contents.capturePage()).toJPEG(82).toString('base64')}`
      const r = (await this.capture(e, { format: 'jpeg', quality: 82 })) as { data?: string }
      return r?.data ? `data:image/jpeg;base64,${r.data}` : 'data:,'
    } catch {
      return 'data:,' // the renderer shows the page area empty
    }
  }

  // ---- tabs (the owner's actions and the relay's Target.*) ----

  async createTab(profile: string, url = 'about:blank', opts: { background?: boolean; byBot?: boolean } = {}): Promise<string> {
    if (!allowedUrl(url)) throw new LocalizedError('browser.webOnly')
    const e = this.newTab(profile, { background: opts.background, byBot: opts.byBot })
    if (url !== 'about:blank') void e.contents.loadURL(url).catch(() => undefined)
    return e.id
  }

  closeTab(profile: string, id: string): void {
    this.removeTab(profile, id)
  }

  /** The bot is done: the tabs it opened close. The owner's own stay, and one the owner used after the bot is the owner's now. */
  closeBotTabs(profile: string): void {
    for (const e of [...(this.browsers.get(profile)?.tabs.values() ?? [])]) if (e.byBot && !e.popup && e.personAt <= e.botAt) this.removeTab(profile, e.id)
  }

  selectTab(profile: string, id: string): void {
    const b = this.browsers.get(profile)
    if (!b?.tabs.has(id) || b.tabs.get(id)!.popup) return
    b.active = id
    this.layout()
    this.refreeze(profile)
    this.d.onChange(profile)
  }

  async navigate(profile: string, input: string): Promise<void> {
    const url = addressToUrl(input)
    if (!allowedUrl(url)) throw new LocalizedError('browser.webOnly')
    const e = this.activeEntry(profile)
    if (!e) {
      await this.createTab(profile, url)
      return
    }
    e.personAt = this.now()
    await e.contents.loadURL(url).catch(() => undefined)
  }

  nav(profile: string, op: 'back' | 'forward' | 'reload'): void {
    const e = this.activeEntry(profile)
    if (!e) return
    e.personAt = this.now()
    const h = e.contents.navigationHistory
    if (op === 'back' && h.canGoBack()) h.goBack()
    else if (op === 'forward' && h.canGoForward()) h.goForward()
    else if (op === 'reload') e.contents.reload()
  }

  /** "Type a code…": straight into the focused field of the page; never logged or kept. */
  typeText(profile: string, text: string): void {
    const e = this.activeEntry(profile)
    if (!e || typeof text !== 'string' || !text) return
    e.personAt = this.now()
    e.contents.focus()
    void e.contents.insertText(text)
  }

  activate(profile: string, id: string): void {
    this.selectTab(profile, id)
  }

  /** ⋯ › Restart the browser / delete its data: every tab closes, cookies and storage go. */
  async clearData(profile: string): Promise<void> {
    for (const id of [...(this.browsers.get(profile)?.tabs.keys() ?? [])]) this.removeTab(profile, id)
    const ses = this.d.fromPartition(partitionOf(profile))
    await ses.clearStorageData()
    await ses.clearCache()
  }

  /** The relay's session call on one tab: echoes and the bot cursor are recorded around it. */
  async send(profile: string, id: string, method: string, params: Record<string, unknown>): Promise<unknown> {
    const e = this.browsers.get(profile)?.tabs.get(id)
    if (!e) throw new Error('Target closed')
    if (blockedMethod(method)) throw new Error(`'${method}' is not available in this browser: downloads always go to the bot's own folder.`)
    if (method === 'DOM.setFileInputFiles' && !filesAllowed(params.files, this.d.downloadsDir(profile)))
      throw new Error("Only files from this browser's own downloads folder can be uploaded.")
    if (method === 'Page.navigate' && !allowedUrl(String(params.url ?? ''))) throw new Error('Only http and https pages can be opened in this browser.')
    if (BOT_ACTS.test(method)) e.botAt = this.now()
    if (method === 'Page.handleJavaScriptDialog' && e.dialogs.answer(params.accept === true, typeof params.promptText === 'string' ? params.promptText : '')) return {}
    if (method.startsWith('Input.')) {
      e.botInputAt = this.now()
      const b = this.browsers.get(profile)!
      if (method === 'Input.dispatchMouseEvent' && Number.isFinite(params.x) && Number.isFinite(params.y)) {
        b.cursor = { x: Number(params.x), y: Number(params.y) }
        this.placeCursor()
        this.d.onChange(profile)
      }
      const done = e.echoes.expect(method, params)
      try {
        return await e.contents.debugger.sendCommand(method, params)
      } finally {
        done()
      }
    }
    if (method === 'Page.captureScreenshot') return this.capture(e, params)
    return e.contents.debugger.sendCommand(method, params)
  }

  /** The still picture of the shown tab, for the relay while the owner holds the browser (the bot's only screenshot then). */
  async heldStill(profile: string): Promise<{ targetId: string; png: string; jpeg: string } | null> {
    const e = this.activeEntry(profile)
    if (!e) return null
    try {
      if (e.visible) {
        const img = await e.contents.capturePage()
        return { targetId: e.id, png: img.toPNG().toString('base64'), jpeg: img.toJPEG(82).toString('base64') }
      }
      const r = (await this.capture(e, { format: 'png' })) as { data?: string }
      if (!r?.data) return null
      return { targetId: e.id, png: r.data, jpeg: r.data }
    } catch {
      return null
    }
  }

  /** The bot was deleted: its tabs close and its partition (cookies, logins, storage, cache) is wiped. */
  async forget(profile: string): Promise<void> {
    await this.clearData(profile)
    this.browsers.delete(profile)
    this.frozen.delete(profile)
    this.cursorHidden.delete(profile)
    if (this.panel?.profile === profile) this.panel = null
    if (this.cursorView?.profile === profile) this.dropCursor()
    this.layout()
  }

  /** Close every view (quit). */
  dispose(): void {
    for (const [profile, b] of this.browsers) for (const id of [...b.tabs.keys()]) this.removeTab(profile, id)
    this.dropCursor()
    if (this.parking && !this.parking.isDestroyed()) this.parking.destroy()
  }

  // ---- internals ----

  private browser(profile: string): Browser {
    if (!PROFILE.test(profile)) throw new LocalizedError('browser.invalidProfile')
    let b = this.browsers.get(profile)
    if (!b) {
      b = { profile, tabs: new Map(), active: null }
      this.browsers.set(profile, b)
    }
    return b
  }

  private configure(profile: string): Session {
    const ses = this.d.fromPartition(partitionOf(profile))
    if (this.configured.has(profile)) return ses
    this.configured.add(profile)
    ses.setUserAgent(cleanUserAgent(ses.getUserAgent()))
    ses.setPermissionRequestHandler((_wc, permission, cb) => cb(GRANTED.has(permission)))
    ses.setPermissionCheckHandler((_wc, permission) => GRANTED.has(permission))
    ses.on('will-download', (_e, item) => {
      const name = path.basename(item.getFilename() || 'download').replace(/[^\w.\- ]+/g, '_') || 'download'
      item.setSavePath(path.join(this.d.downloadsDir(profile), `${Date.now()}-${name}`))
    })
    this.d.setupSession?.(ses)
    return ses
  }

  private webPreferences(profile: string): Electron.WebPreferences {
    return {
      partition: partitionOf(profile),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: false,
      backgroundThrottling: false,
      safeDialogs: true,
      devTools: false
    }
  }

  private host(): BrowserWindow | null {
    const win = this.d.owner()
    if (win && !win.isDestroyed()) return win
    if (!this.parking || this.parking.isDestroyed()) {
      try {
        this.parking = this.d.createParking()
      } catch {
        this.parking = null
      }
    }
    return this.parking
  }

  private newTab(profile: string, o: { background?: boolean; adopt?: WebContents; popup?: boolean; byBot?: boolean } = {}): Entry {
    const b = this.browser(profile)
    if (b.tabs.size >= MAX_TABS) throw new LocalizedError('browser.tooManyTabs', { max: MAX_TABS })
    this.configure(profile)
    const win = this.host()
    if (!win) throw new LocalizedError('browser.noWindow')
    let view: WebContentsView | null = null
    let popup: BrowserWindow | null = null
    if (o.popup) {
      popup = this.d.createPopup({ parent: win, modal: false, show: true, autoHideMenuBar: true, ...POPUP_SIZE, webPreferences: this.webPreferences(profile), ...(o.adopt ? { webContents: o.adopt } : {}) } as Electron.BrowserWindowConstructorOptions)
    } else {
      view = this.d.createView({ webPreferences: this.webPreferences(profile), ...(o.adopt ? { webContents: o.adopt } : {}) })
    }
    const contents = (popup ?? view)!.webContents
    const dialogs = watchPageDialogs(contents, { forOwner: () => !!popup || e.personAt > e.botAt, ask: this.d.askDialog })
    const e: Entry = { id: crypto.randomBytes(16).toString('hex').toUpperCase(), view, popup, contents, echoes: createEchoes(this.now), dialogs, visible: false, personAt: -Infinity, botInputAt: -Infinity, byBot: o.byBot === true, botAt: this.now(), window: null }
    try {
      contents.debugger.attach('1.3')
    } catch (err) {
      this.d.log?.(`browser: debugger attach failed: ${err instanceof Error ? err.message : 'unknown'}`)
    }
    b.tabs.set(e.id, e)
    contents.debugger.on('message', (_ev, method, params, sessionId) => {
      // Child sessions (auto-attached frames) are not relayed: the bot sees flat page sessions only.
      if (sessionId) return
      this.d.onEvent(profile, e.id, method, params)
    })
    contents.debugger.on('detach', () => this.removeTab(profile, e.id))
    contents.on('destroyed', () => this.removeTab(profile, e.id))
    contents.on('render-process-gone', () => this.removeTab(profile, e.id))
    const changed = () => {
      this.d.onTarget(profile, 'changed', this.info(e))
      this.d.onChange(profile)
    }
    contents.on('did-stop-loading', () => {
      if (this.browsers.get(profile)?.active === e.id) this.refreeze(profile)
    })
    for (const ev of ['did-navigate', 'did-navigate-in-page', 'page-title-updated', 'did-start-loading', 'did-stop-loading'] as const) contents.on(ev as 'did-stop-loading', changed)
    contents.on('input-event', (_ev, input) => {
      if (e.echoes.take(input as { type?: string; x?: number; y?: number })) return
      if (PERSON_INPUT.has(String((input as { type?: string }).type))) {
        e.personAt = this.now()
        this.d.onPersonInput(profile)
      }
    })
    // Never a file:, chrome: or app page, however the navigation starts (a link, a redirect, script).
    contents.on('will-navigate', (ev, url) => {
      if (!allowedUrl(url)) ev.preventDefault()
    })
    contents.on('will-redirect', (ev, url) => {
      if (!allowedUrl(url)) ev.preventDefault()
    })
    contents.setWindowOpenHandler((details) => this.openPopup(profile, e, details.url))
    if (popup) {
      popup.on('close', () => dialogs.settle())
      popup.on('closed', () => this.removeTab(profile, e.id))
    } else if (view) {
      view.setBounds({ x: 0, y: 0, ...this.size() })
      view.setVisible(false)
      win.contentView.addChildView(view)
      e.window = win
      // A background tab (the bot's Target.createTarget) becomes the shown one only when nothing else is.
      if (!o.background || !b.active) b.active = e.id
    }
    this.d.onTarget(profile, 'created', this.info(e))
    this.layout()
    if (b.active === e.id) this.refreeze(profile)
    this.d.onChange(profile)
    return e
  }

  /** The owner's own click opened it: a real child window (a sign-in popup). Anything else (the bot's clicks): a tab. */
  private openPopup(profile: string, opener: Entry, url: string): Electron.WindowOpenHandlerResponse {
    const b = this.browsers.get(profile)
    if (!b || b.tabs.size >= MAX_TABS || !allowedUrl(url)) return { action: 'deny' }
    const person = this.now() - opener.personAt < GESTURE_MS && !opener.echoes.inFlight && this.now() - opener.botInputAt >= GESTURE_MS
    return {
      action: 'allow',
      createWindow: (options) => this.newTab(profile, { adopt: (options as { webContents?: WebContents }).webContents, popup: person, byBot: opener.byBot && !person }).contents
    }
  }

  private removeTab(profile: string, id: string): void {
    const b = this.browsers.get(profile)
    const e = b?.tabs.get(id)
    if (!b || !e) return
    b.tabs.delete(id)
    if (b.active === id) b.active = [...b.tabs.values()].filter((x) => !x.popup).at(-1)?.id ?? null
    if (b.tabs.size === 0) b.cursor = undefined
    const lost = e.dialogs.lost()
    if (lost) this.lost.push(e)
    else e.dialogs.settle()
    try {
      if (e.popup && !e.popup.isDestroyed()) lost ? e.popup.hide() : e.popup.close()
      if (e.view) {
        e.view.setVisible(false)
        if (e.window && !e.window.isDestroyed()) e.window.contentView.removeChildView(e.view)
      }
    } catch {
      /* already gone */
    }
    try {
      if (!lost && e.contents.debugger.isAttached()) e.contents.debugger.detach()
    } catch {
      /* already gone */
    }
    try {
      if (!lost && !e.contents.isDestroyed()) e.contents.close({ waitForBeforeUnload: false })
    } catch {
      /* already gone */
    }
    this.d.onTarget(profile, 'destroyed', { targetId: id, type: 'page', title: '', url: '' })
    this.layout()
    this.refreeze(profile)
    this.d.onChange(profile)
  }

  private activeEntry(profile: string): Entry | undefined {
    const b = this.browsers.get(profile)
    return b?.active ? b.tabs.get(b.active) : undefined
  }

  private info(e: Entry): RelayTargetInfo {
    return { targetId: e.id, type: 'page', title: safe(() => e.contents.getTitle(), ''), url: safe(() => e.contents.getURL(), '') || 'about:blank' }
  }

  private size(): { width: number; height: number } {
    return this.panel ? { width: this.panel.rect.width, height: this.panel.rect.height } : HIDDEN_SIZE
  }

  /** Shows the active tab of the panel's profile over the panel (unless frozen); every other view is hidden. */
  private layout(): void {
    const win = this.d.owner()
    const shownIn = win && !win.isDestroyed() ? win : null
    for (const [profile, b] of this.browsers) {
      for (const e of b.tabs.values()) {
        if (e.popup || !e.view) continue
        const visible = !!shownIn && this.panel?.profile === profile && b.active === e.id && !this.frozen.has(profile)
        try {
          if (visible) {
            if (e.window !== shownIn) {
              if (e.window && !e.window.isDestroyed()) e.window.contentView.removeChildView(e.view)
              shownIn!.contentView.addChildView(e.view)
              e.window = shownIn
            } else if (!e.visible) {
              // re-add: the view goes on top of the app's own content
              shownIn!.contentView.addChildView(e.view)
            }
            e.view.setBounds(this.panel!.rect)
            // A view first shown after it loaded hidden keeps a black surface until a frame is forced:
            // invalidate alone does not do it, a capture does (the picture itself is not used).
            if (!e.visible) {
              e.contents.invalidate()
              void e.contents.capturePage().catch(() => undefined)
            }
          } else if (e.visible) {
            e.view.setBounds({ x: 0, y: 0, ...this.size() })
          }
          e.view.setVisible(visible)
        } catch (err) {
          this.d.log?.(`browser: layout failed: ${err instanceof Error ? err.message : 'unknown'}`)
        }
        e.visible = visible
      }
    }
    this.placeCursor()
  }

  /** The bot's cursor over the shown page (a small transparent view above the page view), or hidden. */
  private placeCursor(): void {
    const win = this.d.owner()
    const p = this.panel?.profile
    const b = p ? this.browsers.get(p) : undefined
    const e = b?.active ? b.tabs.get(b.active) : undefined
    const show = !!win && !win.isDestroyed() && !!p && !!b?.cursor && !!e?.visible && !this.cursorHidden.has(p)
    if (!show) {
      if (this.cursorView) safe(() => this.cursorView!.view.setVisible(false), undefined)
      return
    }
    try {
      if (!this.cursorView || this.cursorView.profile !== p) {
        if (this.cursorView) this.dropCursor()
        const view = this.d.createView({ webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, javascript: false, devTools: false, partition: 'nisso-bot-cursor' } })
        view.setBackgroundColor('#00000000')
        void view.webContents.loadURL(cursorPage(p!)).catch(() => undefined)
        this.cursorView = { view, profile: p!, window: null }
      }
      const c = this.cursorView
      // Always on top: (re-)adding moves it above the page view.
      if (c.window && c.window !== win && !c.window.isDestroyed()) c.window.contentView.removeChildView(c.view)
      win!.contentView.addChildView(c.view)
      c.window = win
      const r = this.panel!.rect
      const x = Math.round(r.x + Math.min(Math.max(0, b!.cursor!.x), r.width - 4))
      const y = Math.round(r.y + Math.min(Math.max(0, b!.cursor!.y), r.height - 4))
      c.view.setBounds({ x, y, width: Math.min(CURSOR_SIZE.width, r.x + r.width - x), height: Math.min(CURSOR_SIZE.height, r.y + r.height - y) })
      c.view.setVisible(true)
    } catch (err) {
      this.d.log?.(`browser: cursor failed: ${err instanceof Error ? err.message : 'unknown'}`)
    }
  }

  private dropCursor(): void {
    const c = this.cursorView
    this.cursorView = null
    if (!c) return
    try {
      if (c.window && !c.window.isDestroyed()) c.window.contentView.removeChildView(c.view)
      if (!c.view.webContents.isDestroyed()) c.view.webContents.close()
    } catch {
      /* gone */
    }
  }

  /**
   * Chromium draws nothing for a view it does not show, and a screenshot of an undrawn page waits for a frame that never
   * comes: a hidden tab is shown for the capture with all but one pixel past the window's corner, and the capture has
   * a deadline after which capturePage is used.
   */
  private async capture(e: Entry, params: Record<string, unknown>): Promise<unknown> {
    let restore = () => {}
    const win = e.window
    if (!e.visible && e.view && win && !win.isDestroyed()) {
      const [w, h] = win.getContentSize()
      const page = this.size()
      e.view.setBounds({ x: Math.max(0, w - 1), y: Math.max(0, h - 1), ...page })
      e.view.setVisible(true)
      restore = () => {
        if (e.visible || !e.view) return
        e.view.setVisible(false)
        e.view.setBounds({ x: 0, y: 0, ...page })
      }
    }
    let timer: NodeJS.Timeout | undefined
    try {
      return await Promise.race([
        e.contents.debugger.sendCommand('Page.captureScreenshot', params),
        new Promise((resolve, reject) => {
          timer = setTimeout(() => {
            e.contents.capturePage().then((img) => resolve({ data: img.toPNG().toString('base64') }), reject)
          }, CAPTURE_MS)
        })
      ])
    } finally {
      if (timer) clearTimeout(timer)
      restore()
    }
  }
}

function safe<T>(fn: () => T, fallback: T): T {
  try {
    return fn()
  } catch {
    return fallback
  }
}

const valid = (r: BrowserRect): boolean =>
  [r.x, r.y, r.width, r.height].every((n) => typeof n === 'number' && Number.isFinite(n)) && r.width > 0 && r.height > 0 && r.width < 20000 && r.height < 20000

const round = (r: BrowserRect): BrowserRect => ({ x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) })
