import { useMemo, type ReactNode } from 'react'
import type { NewPaneTab } from '../pane/store'
import { useOptionalPaneHost, type PaneHost } from '../shell/PaneHost'
import { LinkHandlerContext, type LinkHandler } from '../ui/Markdown'
import { isMobile } from '../mobile/platform'
import { basename, resolvePath, scheme } from '../viewers/paths'
import { translateLive } from '../../shared/i18n/errors'
import { hasKnownExt } from '../../shared/pathExt'

export type LinkTarget = { kind: 'file'; path: string } | { kind: 'url'; url: string } | { kind: 'external'; href: string }

export { KNOWN_EXT, hasKnownExt } from '../../shared/pathExt'

/** Conservative: inline code that is a `/Users/…` or `~/…` path with a known extension and no spaces. */
export function linkablePath(text: string): boolean {
  return /^(\/Users\/|~\/)\S+$/.test(text) && hasKnownExt(text)
}

/** Pages that may open in a pane url tab: local dev servers only (public sites mostly refuse framing). */
export const PANE_URL = /^(http:\/\/(localhost|127\.0\.0\.1)|https:\/\/localhost)(:\d+)?(\/|[?#]|$)/i

/**
 * Where a link opens: local paths (`/…`, `~/…`, `file://`) in a file tab; `http://localhost`, `http://127.0.0.1`
 * and `https://localhost` pages in a url tab; every other http(s) and mailto in the external browser
 * (most public sites refuse framing). Anything else (relative, `#`, `javascript:`) is null.
 */
export function classifyLink(href: string): LinkTarget | null {
  const h = href.trim()
  const s = scheme(h)
  if (s === 'file' || (!s && (h.startsWith('~/') || (h.startsWith('/') && !h.startsWith('//'))))) {
    return { kind: 'file', path: resolvePath('/', h) }
  }
  if ((s === 'http' || s === 'https') && PANE_URL.test(h)) return { kind: 'url', url: h }
  if (s === 'http' || s === 'https' || s === 'mailto') return { kind: 'external', href: h }
  return null
}

/** A url tab's title: host plus path (no scheme, no trailing slash). */
export function urlTitle(url: string): string {
  try {
    const u = new URL(url)
    const path = u.pathname === '/' ? '' : u.pathname.replace(/\/$/, '')
    return `${u.host}${path}`
  } catch {
    return url
  }
}

export function tabFor(target: { kind: 'file'; path: string } | { kind: 'url'; url: string }): NewPaneTab {
  return target.kind === 'file'
    ? { kind: 'file', path: target.path, title: basename(target.path) }
    : { kind: 'url', url: target.url, title: urlTitle(target.url) }
}

/** Opens a classified link: in the pane when there is one, else urls externally (files then do nothing). */
export function openLink(host: PaneHost | null, target: LinkTarget, newColumn: boolean): void {
  if (target.kind === 'external') {
    void window.nisso.openExternal(target.href).catch(() => {})
  } else if (host) {
    host.open(tabFor(target), { newColumn })
  } else if (target.kind === 'url') {
    void window.nisso.openExternal(target.url).catch(() => {})
  }
}

/**
 * Markdown links (and, with `codePaths`, inline-code paths) inside open in the pane. `resolve` maps a
 * link first (the file viewer resolves relative paths against the file's folder); `openFile` takes the local files
 * instead of the pane (outside a chat they open on the Documents page).
 */
export function PaneLinks({ children, codePaths, resolve, openFile }: { children: ReactNode; codePaths?: boolean; resolve?: (href: string) => LinkTarget | null; openFile?: (path: string) => void }) {
  const host = useOptionalPaneHost()
  const handler = useMemo<LinkHandler>(
    () => ({
      onLink(href, ev) {
        const target = (resolve ?? classifyLink)(href)
        if (target?.kind === 'file' && openFile) openFile(target.path)
        else if (target) openLink(host, target, ev.metaKey)
      },
      linkable: codePaths ? linkablePath : undefined,
      // The phone has no pane: local files and pages exist only on the Mac.
      disabled: isMobile() ? (href) => ((resolve ?? classifyLink)(href)?.kind === 'external' ? null : translateLive('viewers.macOnly')) : undefined
    }),
    [host, codePaths, resolve, openFile]
  )
  return <LinkHandlerContext.Provider value={handler}>{children}</LinkHandlerContext.Provider>
}
