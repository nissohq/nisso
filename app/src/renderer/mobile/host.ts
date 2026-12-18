import type { AppToPage, PageToApp } from '../../shared/bridge/host'
import { flushAll } from './flush'
import { isHosted } from './platform'
import { cameFrom } from './routes'

export interface HostPort {
  post(m: PageToApp): void
  on(cb: (m: AppToPage) => void): () => void
}

function read(e: MessageEvent): AppToPage | null {
  // The app's own event has neither: what another window sends, a frame for example, has both.
  if (e.source || e.origin || typeof e.data !== 'string') return null
  try {
    const m: unknown = JSON.parse(e.data)
    return m && typeof m === 'object' ? (m as AppToPage) : null
  } catch {
    return null
  }
}

/** The way to the app around this page; null in a browser. */
export function hostPort(): HostPort | null {
  if (!isHosted()) return null
  const app = (window as unknown as { ReactNativeWebView?: { postMessage(s: string): void } }).ReactNativeWebView
  return {
    post: (m) => app?.postMessage(JSON.stringify(m)),
    on: (cb) => {
      const heard = (e: MessageEvent): void => {
        const m = read(e)
        if (m) cb(m)
      }
      window.addEventListener('message', heard)
      return () => window.removeEventListener('message', heard)
    }
  }
}

/** A place in this page as the app says it: `/#/inbox`. */
const urlHere = (): string => `/${window.location.hash}`
/** A list that is come back to has its rows again within this, or it has become shorter. */
const SCROLL_WITHIN_MS = 2000

export const sayReady = (host: HostPort): void => host.post({ type: 'ready', url: urlHere(), back: cameFrom() !== null })

/**
 * The app's tabs share this one page: it goes where the app says, tells where it went by itself, and remembers how far each
 * place was scrolled.
 */
export function followHost(host: HostPort): () => void {
  const scrolled = new Map<string, number>()
  /** Where `go` is on its way to. */
  let wanted: string | null = null
  let stopScroll = (): void => {}

  function scrollBack(to: number): void {
    const until = performance.now() + SCROLL_WITHIN_MS
    let frame = 0
    stopScroll = () => {
      cancelAnimationFrame(frame)
      window.removeEventListener('touchstart', stopScroll)
    }
    const step = (): void => {
      const isThere = document.documentElement.scrollHeight - window.innerHeight >= to
      if (isThere || performance.now() > until) {
        stopScroll()
        window.scrollTo(0, to)
      } else frame = requestAnimationFrame(step)
    }
    window.addEventListener('touchstart', stopScroll, { passive: true })
    // Once the new place is drawn.
    frame = requestAnimationFrame(step)
  }

  function go(url: unknown): void {
    if (typeof url !== 'string' || !url.startsWith('/#/')) return
    const hash = url.slice(1)
    if (hash === window.location.hash) return window.scrollTo({ top: 0, behavior: window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' })
    scrolled.set(window.location.hash, window.scrollY)
    wanted = hash
    if (cameFrom() === hash) window.history.back()
    else window.location.hash = hash
  }

  const moved = (): void => {
    stopScroll()
    const { hash } = window.location
    if (hash === wanted) scrollBack(scrolled.get(hash) ?? 0)
    wanted = null
    host.post({ type: 'route', url: urlHere(), back: cameFrom() !== null })
  }
  window.addEventListener('hashchange', moved)
  const off = host.on((m) => {
    if (m.type === 'go') go(m.url)
    else if (m.type === 'flush') void flushAll().then(() => host.post({ type: 'flushed' }))
  })
  return () => {
    stopScroll()
    off()
    window.removeEventListener('hashchange', moved)
  }
}
