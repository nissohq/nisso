import { spkiPin } from '../../core/vps/selfsigned'
import type { Peer } from '../../shared/homebase'
import { VPS_VIEW } from '../../shared/vps-view'

/**
 * A guest Mac shows the home's web UI (spec 30 §3): the home's `mobile.html` in a sandboxed view under the app's own
 * strip ("Home: … · Move back here"). The view stays on the home's https origin; it gets no preload and no
 * Node, and pairing works exactly as on a phone (the home checks the device token as today).
 */
export const GUEST_STRIP_HEIGHT = 40
export const GUEST_PARTITION = 'persist:homebase-guest'

export interface GuestViewLike {
  webContents: {
    loadURL(url: string): Promise<unknown>
    on(ev: 'will-navigate' | 'will-redirect', cb: (e: { preventDefault(): void }, url: string) => void): unknown
    on(ev: 'did-navigate', cb: (e: unknown, url: string, httpResponseCode: number) => void): unknown
    on(ev: 'did-fail-load', cb: (e: unknown, code: number, desc: string, url: string, isMainFrame: boolean) => void): unknown
    on(ev: 'render-process-gone', cb: () => void): unknown
    setWindowOpenHandler(h: (d: { url: string }) => { action: 'deny' }): void
    send(channel: string, ...args: unknown[]): void
    focus(): void
  }
  setBounds(r: { x: number; y: number; width: number; height: number }): void
}

export interface GuestViewDeps<V extends GuestViewLike = GuestViewLike> {
  win: {
    contentView: { addChildView(v: V): void; removeChildView(v: V): void }
    getContentBounds(): { width: number; height: number }
    on(ev: 'resize', cb: () => void): unknown
  }
  /** `desk`: the view shows the VPS's desktop page, which says when it has something to show. */
  createView: (prefs: { sandbox: true; contextIsolation: true; nodeIntegration: false; webSecurity: true; partition: string }, desk: { ready(): void } | null) => V
  openExternal: (url: string) => Promise<unknown>
  /** Spec https pairing §8.5: a fresh pairing code's link from the VPS (asked with this Mac's session); https peers only. */
  pairUrl?: () => Promise<string>
  /** The name the view pairs under ("MacBook (view)"). */
  viewName?: () => string
  now?: () => number
}

/** The page has no key (first load) or it was revoked: it navigates here, the guard catches it and the Mac pairs it. */
export const NEEDS_PAIRING_URL = 'nisso:needs-pairing'
/** A page that keeps asking (a VPS that refuses) is paired at most once in this time. */
const PAIR_EVERY_MS = 15_000

/**
 * D17: the view's certificate check for a pinned VPS: for its host only the pinned key counts; every other host gets
 * Chromium's own verdict (-3). Electron: 0 = accept, -2 = refuse.
 */
export function pinVerifyProc(host: string, pin: string) {
  return (req: { hostname: string; certificate: { data: string } }, cb: (code: number) => void): void => {
    if (req.hostname !== host) return cb(-3)
    let ok = false
    try {
      ok = spkiPin(req.certificate.data) === pin
    } catch {
      ok = false
    }
    cb(ok ? 0 : -2)
  }
}

/** A page that did not load is tried again this soon while it is wanted. */
const RETRY_MS = 5_000
/** A VPS that had no desktop page yet (an older server) is asked for it again when it is next shown, at most this often. */
const DESK_AGAIN_MS = 60_000
/** Chromium's code of a load that another one replaced. */
const ABORTED = -3

/** `<origin>/mobile.html` of an https home, else null. */
export function guestPage(home: Peer): { origin: string; page: string } | null {
  try {
    const u = new URL(home.url)
    if (u.protocol !== 'https:') return null
    return { origin: u.origin, page: `${u.origin}/mobile.html` }
  } catch {
    return null
  }
}

const sameOrigin = (url: string, origin: string): boolean => {
  try {
    return new URL(url).origin === origin
  } catch {
    return false
  }
}

export interface GuestView {
  /** `left`: beside the app's sidebar of that width, from the top; without it, under the strip (an old one-home state). */
  show(left?: number): void
  hide(): void
  visible(): boolean
  /** The VPS's desktop page is on screen, with tabs of its own: Cmd+W is its. False: it is not. */
  send(channel: string, ...args: unknown[]): boolean
  /** Opens this item on the VPS's desktop page, as soon as that is on screen. */
  open(key: string): void
  /** The server was replaced: its page is loaded again. */
  reload(): void
}

/**
 * An https VPS shows its desktop page (`desktop.html`): the same Nisso as the Mac's, over the whole window, once it has
 * drawn something. Until then, and while the VPS does not answer, the app's own sidebar is there (renderer VpsShell). An
 * older server has the phone page only: that stays beside the sidebar, as does everything on the tailnet.
 */
export function guestView<V extends GuestViewLike>(d: GuestViewDeps<V>, home: Peer): GuestView | null {
  const p = guestPage(home)
  if (!p) return null
  // §8.5: an https VPS pairs this view by itself; `?view=1` tells the phone page it may ask for that.
  const auto = home.transport === 'https' && !!d.pairUrl
  const deskPage = `${p.origin}/desktop.html`
  const now = d.now ?? Date.now
  let view: V | null = null
  let shown = false
  let attached = false
  let beside: number | undefined
  let page: 'desk' | 'phone' = auto ? 'desk' : 'phone'
  let ready = false
  let failed = false
  let askedAt = 0
  let toOpen: string | null = null
  let retry: ReturnType<typeof setTimeout> | undefined
  const layout = () => {
    if (!view) return
    const b = d.win.getContentBounds()
    if (page === 'desk') return view.setBounds({ x: 0, y: 0, width: b.width, height: b.height })
    if (beside) return view.setBounds({ x: beside, y: 0, width: Math.max(0, b.width - beside), height: b.height })
    view.setBounds({ x: 0, y: GUEST_STRIP_HEIGHT, width: b.width, height: Math.max(0, b.height - GUEST_STRIP_HEIGHT) })
  }
  /** On screen exactly when it is wanted and has something to show. */
  const settle = () => {
    if (!view) return
    const want = shown && (page === 'phone' || ready)
    if (want && !attached) {
      d.win.contentView.addChildView(view)
      if (page === 'desk') view.webContents.focus()
    } else if (!want && attached) d.win.contentView.removeChildView(view)
    attached = want
    if (!want) return
    layout()
    if (page === 'desk' && toOpen !== null) {
      view.webContents.send(VPS_VIEW.open, toOpen)
      toOpen = null
    }
  }
  const load = (url: string): void => void view?.webContents.loadURL(url).catch((e) => console.error('Guest view load failed:', e instanceof Error ? e.message : e))
  const start = (): void => {
    clearTimeout(retry)
    ready = failed = false
    if (page === 'desk') askedAt = now()
    load(page === 'desk' ? deskPage : auto ? `${p.page}?view=1` : p.page)
  }
  const make = (): V => {
    let pairedAt = -Infinity
    const pair = async (): Promise<void> => {
      if (now() - pairedAt < PAIR_EVERY_MS) return
      pairedAt = now()
      const url = await d.pairUrl!()
      if (!sameOrigin(url, p.origin)) return
      // Another query: the same page with another fragment only would not load again.
      const to = page === 'desk' ? `${deskPage}?pair=${now()}${new URL(url).hash}` : url
      await v.webContents.loadURL(`${to}&kind=view&name=${encodeURIComponent((d.viewName?.() ?? 'Mac').slice(0, 60))}`)
    }
    const v = d.createView(
      { sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true, partition: GUEST_PARTITION },
      auto
        ? {
            ready: () => {
              if (page !== 'desk') return
              ready = true
              settle()
            }
          }
        : null
    )
    const guard = (e: { preventDefault(): void }, url: string) => {
      if (url === NEEDS_PAIRING_URL) {
        e.preventDefault()
        if (auto) void pair().catch((err) => console.error('Guest view pairing failed:', err instanceof Error ? err.message : err))
        return
      }
      if (!sameOrigin(url, p.origin)) e.preventDefault()
    }
    v.webContents.on('will-navigate', guard)
    v.webContents.on('will-redirect', guard)
    v.webContents.setWindowOpenHandler(({ url }) => {
      // Links out open in the browser (https only); nothing opens inside the app.
      if (/^https:\/\//i.test(url)) void d.openExternal(url).catch(() => undefined)
      return { action: 'deny' }
    })
    if (auto) {
      const again = () => {
        ready = false
        failed = true
        settle()
        clearTimeout(retry)
        if (shown) retry = setTimeout(start, RETRY_MS)
      }
      v.webContents.on('did-navigate', (_e, _url, code) => {
        if (page !== 'desk' || code < 400) return
        if (code !== 404) return again()
        page = 'phone'
        start()
        settle()
      })
      v.webContents.on('did-fail-load', (_e, code, _desc, _url, isMainFrame) => {
        if (page === 'desk' && isMainFrame && code !== ABORTED) again()
      })
      v.webContents.on('render-process-gone', again)
    }
    d.win.on('resize', layout)
    return v
  }
  return {
    show(left) {
      beside = left
      const was = shown
      shown = true
      if (!view) {
        view = make()
        start()
      } else if (!was && (failed || (auto && page === 'phone' && now() - askedAt > DESK_AGAIN_MS))) {
        if (auto) page = 'desk'
        start()
      }
      settle()
      if (attached) layout()
    },
    hide() {
      shown = false
      clearTimeout(retry)
      settle()
    },
    visible: () => shown,
    open(key) {
      toOpen = key
      settle()
    },
    reload() {
      if (!view) return
      if (auto) page = 'desk'
      start()
      settle()
    },
    send(channel, ...args) {
      if (!view || !attached || page !== 'desk') return false
      view.webContents.send(channel, ...args)
      return true
    }
  }
}

/** The running guest view (set by main/index.ts when the start plan says guestUi, or for the shared-mode VPS view). */
let current: GuestView | null = null
export const setGuestView = (g: GuestView | null): void => {
  current = g
}
export const currentGuestView = (): GuestView | null => current

/** Makes a view on the main window (set by main/index.ts once the window exists). */
let factory: ((peer: Peer) => GuestView | null) | null = null
export const setGuestViewFactory = (f: ((peer: Peer) => GuestView | null) | null): void => {
  factory = f
}
/** The peer's address or key changed (a migration or a repair): the next show makes a new view. */
export function resetGuestView(): void {
  current?.hide()
  current = null
}
/** The current view, or a new one for `peer` (a VPS added in this run of the app, spec 2026-12-12 §10). */
export function ensureGuestView(peer: Peer | null): GuestView | null {
  if (!current && peer && factory) current = factory(peer)
  return current
}
