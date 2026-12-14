import { parseAppUrl } from '../../shared/apps'
import { tMain } from '../i18n'
import { IDENTITY } from '../../shared/identity'

/** The part of a BrowserWindow the app windows use (injected, so tests need no Electron). */
export interface AppWinLike {
  loadURL(url: string): unknown
  isDestroyed(): boolean
  isMinimized(): boolean
  restore(): void
  show(): void
  focus(): void
  setTitle(t: string): void
  on(event: 'closed', cb: () => void): unknown
  webContents: {
    setWindowOpenHandler(cb: (d: { url: string }) => { action: 'deny' }): void
    on(event: 'will-navigate' | 'will-redirect', cb: (e: { preventDefault(): void }, url: string) => void): void
  }
}

export interface AppWindowsDeps {
  create(o: { title: string; partition: string }): AppWinLike
  /** The stored app, or null when it is gone. */
  find(slug: string): { title: string } | null
  urlFor(slug: string, version?: number): string | null
  openExternal(url: string): void
}

export const goneText = (): string => tMain('errors.apps.gone')

export function gonePage(): string {
  const html =
    `<!doctype html><meta charset="utf-8"><title>${IDENTITY.productName}</title>` +
    `<style>body{margin:0;height:100vh;display:grid;place-items:center;font:15px -apple-system,system-ui,sans-serif;color:#555;background:#fafafa}` +
    `@media(prefers-color-scheme:dark){body{background:#1c1c1e;color:#bbb}}</style><p>${goneText()}</p>`
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`
}

/** Navigation stays on the app's own path of the app server; everything else leaves for the browser. */
export function allowAppNavigation(target: string, appBase: string): boolean {
  try {
    const t = new URL(target)
    const b = new URL(appBase)
    return t.origin === b.origin && t.pathname.startsWith(`/apps/${b.pathname.split('/')[2]}/`)
  } catch {
    return false
  }
}

const EXTERNAL = new Set(['http:', 'https:'])

/** One window per app; a second open focuses it (and moves it to the requested version). */
export function createAppWindows(deps: AppWindowsDeps) {
  const open = new Map<string, { win: AppWinLike; url: string }>()

  function openApp(slug: string, version?: number): void {
    const app = deps.find(slug)
    const url = app ? deps.urlFor(slug, version) : null
    const live = open.get(slug)
    if (live && !live.win.isDestroyed()) {
      if (url && live.url !== url) {
        live.win.loadURL(url)
        live.url = url
      } else if (!url) {
        live.win.loadURL(gonePage())
        live.url = ''
      }
      if (live.win.isMinimized()) live.win.restore()
      live.win.show()
      live.win.focus()
      return
    }
    const win = deps.create({ title: app?.title ?? IDENTITY.productName, partition: `persist:published-app-${slug}` })
    win.setTitle(app?.title ?? IDENTITY.productName)
    open.set(slug, { win, url: url ?? '' })
    win.on('closed', () => {
      if (open.get(slug)?.win === win) open.delete(slug)
    })
    // Guards are always attached (a "gone" window can later be reused for a republished app);
    // the base is whatever the window currently shows, and nothing is allowed while it is gone.
    const baseNow = (): string => open.get(slug)?.url ?? ''
    const guard = (e: { preventDefault(): void }, to: string): void => {
      const base = baseNow()
      if (base && allowAppNavigation(to, base)) return
      e.preventDefault()
      if (base && isExternal(to) && !sameOrigin(to, base)) deps.openExternal(to)
    }
    win.webContents.on('will-navigate', guard)
    win.webContents.on('will-redirect', guard)
    win.webContents.setWindowOpenHandler(({ url: to }) => {
      const base = baseNow()
      if (base && isExternal(to) && !sameOrigin(to, base)) deps.openExternal(to)
      return { action: 'deny' }
    })
    win.loadURL(!url || !app ? gonePage() : url)
    win.show()
    win.focus()
  }

  return {
    open: openApp,
    /** `<scheme>://apps/<slug>[/v<n>]` (any of `allSchemes()`); false when the url is not one of ours. */
    openUrl(raw: string): boolean {
      const p = parseAppUrl(raw)
      if (!p) return false
      openApp(p.slug, p.version)
      return true
    },
    openWindows: () => open.size
  }
}

/** Other apps of the same server never open in the browser from here. */
function sameOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin
  } catch {
    return false
  }
}

function isExternal(u: string): boolean {
  try {
    return EXTERNAL.has(new URL(u).protocol)
  } catch {
    return false
  }
}

/** The app url (current or legacy scheme) in a command line (Windows/Linux second instance), if any. */
export function appUrlFromArgv(argv: readonly string[]): string | null {
  return argv.find((a) => parseAppUrl(a) !== null) ?? null
}

/**
 * Collects protocol urls that arrive before the app is ready (cold start via `open-url`) and replays the last one.
 * `pending()` lets startup know the launch was for an app window (the main window then stays hidden).
 */
export function createAppLinkRouter(open: (url: string) => boolean) {
  let ready = false
  let queued: string | null = null
  return {
    handle(url: string): void {
      if (parseAppUrl(url) === null) return
      if (ready) open(url)
      else queued = url
    },
    pending: (): boolean => queued !== null,
    ready(): void {
      ready = true
      const q = queued
      queued = null
      if (q) open(q)
    }
  }
}
