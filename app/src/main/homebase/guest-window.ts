import { spkiPin } from '../../core/vps/selfsigned'
import type { Peer } from '../../shared/homebase'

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
    setWindowOpenHandler(h: (d: { url: string }) => { action: 'deny' }): void
  }
  setBounds(r: { x: number; y: number; width: number; height: number }): void
}

export interface GuestViewDeps<V extends GuestViewLike = GuestViewLike> {
  win: {
    contentView: { addChildView(v: V): void; removeChildView(v: V): void }
    getContentBounds(): { width: number; height: number }
    on(ev: 'resize', cb: () => void): unknown
  }
  createView: (prefs: { sandbox: true; contextIsolation: true; nodeIntegration: false; webSecurity: true; partition: string }) => V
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
  show(): void
  hide(): void
  visible(): boolean
}

export function guestView<V extends GuestViewLike>(d: GuestViewDeps<V>, home: Peer): GuestView | null {
  const p = guestPage(home)
  if (!p) return null
  let view: V | null = null
  let shown = false
  const layout = () => {
    if (!view) return
    const b = d.win.getContentBounds()
    view.setBounds({ x: 0, y: GUEST_STRIP_HEIGHT, width: b.width, height: Math.max(0, b.height - GUEST_STRIP_HEIGHT) })
  }
  const make = (): V => {
    // §8.5: an https VPS pairs this view by itself; `?view=1` tells the page it may ask for that.
    const auto = home.transport === 'https' && !!d.pairUrl
    const now = d.now ?? Date.now
    let pairedAt = -Infinity
    const pair = async (): Promise<void> => {
      if (now() - pairedAt < PAIR_EVERY_MS) return
      pairedAt = now()
      const url = await d.pairUrl!()
      if (!sameOrigin(url, p.origin)) return
      await v.webContents.loadURL(`${url}&kind=view&name=${encodeURIComponent((d.viewName?.() ?? 'Mac').slice(0, 60))}`)
    }
    const v = d.createView({ sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true, partition: GUEST_PARTITION })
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
    void v.webContents.loadURL(auto ? `${p.page}?view=1` : p.page).catch((e) => console.error('Guest view load failed:', e instanceof Error ? e.message : e))
    d.win.on('resize', layout)
    return v
  }
  return {
    show() {
      if (shown) return
      view ??= make()
      d.win.contentView.addChildView(view)
      layout()
      shown = true
    },
    hide() {
      if (!shown || !view) return
      d.win.contentView.removeChildView(view)
      shown = false
    },
    visible: () => shown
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
