export type MobileRoute =
  | { tab: 'home' }
  | { tab: 'inbox'; item?: string }
  /** `project`: the one picked for a new conversation, which a reload keeps. */
  | { tab: 'chat'; session?: string; profile?: string; project?: string }
  | { tab: 'bots'; bot?: string; view?: 'chat' | 'runs' | 'settings'; session?: string; section?: string }
  | { tab: 'more'; section?: MoreSection; path?: string[] }

export type MoreSection = 'projects' | 'kanban' | 'cron' | 'files' | 'settings'
export const MORE_SECTIONS: readonly MoreSection[] = ['projects', 'kanban', 'cron', 'files', 'settings']

export type MobileTab = MobileRoute['tab']

/** The screens behind the bottom bar's buttons. Everything else takes the whole screen, with a back button. */
export function isRoot(r: MobileRoute): boolean {
  switch (r.tab) {
    case 'home':
      return true
    case 'inbox':
      return r.item === undefined
    case 'bots':
      return r.bot === undefined
    case 'more':
      return r.section === undefined
    case 'chat':
      return false
  }
}

const dec = (s: string): string => {
  try {
    return decodeURIComponent(s)
  } catch {
    return s
  }
}

const enc = encodeURIComponent

/**
 * `#/home`, `#/inbox[/<key>]`, `#/chat[/<profile>/<sessionId|new[/<project>]>]`,
 * `#/bots[/<name>[/<chat|runs>[/<sessionId|new>]]]`, `#/bots/<name>/settings[/<section>]`, `#/more[/<section>[/<seg>…]]`. Unknown values fall back
 * to the tab root; anything else is Home. `#/chat` alone is the list of all conversations. A bot session of 'new' stays the literal 'new' (the screen treats it as a new chat).
 */
export function parseHash(h: string): MobileRoute {
  const parts = h.replace(/^#\/?/, '').split('/').filter(Boolean)
  switch (parts[0]) {
    case 'inbox':
      return parts[1] ? { tab: 'inbox', item: dec(parts.slice(1).join('/')) } : { tab: 'inbox' }
    case 'chat': {
      if (!parts[1]) return { tab: 'chat' }
      const profile = dec(parts[1])
      if (parts[2] === 'new' && parts[3]) return { tab: 'chat', profile, project: dec(parts[3]) }
      if (!parts[2] || parts[2] === 'new') return { tab: 'chat', profile }
      return { tab: 'chat', profile, session: dec(parts.slice(2).join('/')) }
    }
    case 'bots': {
      if (!parts[1]) return { tab: 'bots' }
      const bot = dec(parts[1])
      const view = parts[2]
      if (view === 'settings') return parts[3] ? { tab: 'bots', bot, view, section: dec(parts[3]) } : { tab: 'bots', bot, view }
      if (view === 'chat' || view === 'runs') return parts[3] ? { tab: 'bots', bot, view, session: dec(parts[3]) } : { tab: 'bots', bot, view }
      return { tab: 'bots', bot }
    }
    case 'more': {
      const section = MORE_SECTIONS.find((s) => s === parts[1])
      if (!section) return { tab: 'more' }
      return parts.length > 2 ? { tab: 'more', section, path: parts.slice(2).map(dec) } : { tab: 'more', section }
    }
    default:
      return { tab: 'home' }
  }
}

export function toHash(r: MobileRoute): string {
  switch (r.tab) {
    case 'home':
      return '#/home'
    case 'inbox':
      return r.item ? `#/inbox/${encodeURIComponent(r.item)}` : '#/inbox'
    case 'chat': {
      if (!r.profile && !r.session) return '#/chat'
      const profile = encodeURIComponent(r.profile ?? 'default')
      if (r.session) return `#/chat/${profile}/${encodeURIComponent(r.session)}`
      return r.project ? `#/chat/${profile}/new/${enc(r.project)}` : `#/chat/${profile}/new`
    }
    case 'bots': {
      if (!r.bot) return '#/bots'
      if (!r.view) return `#/bots/${enc(r.bot)}`
      const base = `#/bots/${enc(r.bot)}/${r.view}`
      const rest = r.view === 'settings' ? r.section : r.session
      return rest ? `${base}/${enc(rest)}` : base
    }
    case 'more': {
      if (!r.section) return '#/more'
      return `#/more/${r.section}${(r.path ?? []).map((p) => `/${enc(p)}`).join('')}`
    }
  }
}

/** The list of projects; `path`: the id of one, the part of it that is open, and the folders under its documents. */
export const projectsRoute = (...path: string[]): MobileRoute => ({ tab: 'more', section: 'projects', ...(path.length > 0 && { path }) })

/** A document open on the phone: `#/more/files/doc/<path>`, the path one segment (the list stays at `#/more/files`). */
export const docRoute = (path: string): MobileRoute => ({ tab: 'more', section: 'files', path: ['doc', path] })

/** The path of the document a route opens; null when it opens none. */
export function docOf(r: MobileRoute): string | null {
  return r.tab === 'more' && r.section === 'files' && r.path?.[0] === 'doc' && r.path[1] ? r.path[1] : null
}

const EMBED = '#/doc-embed/'

/** The document's writing surface alone, for the iPhone app's WebView: `#/doc-embed/<encoded path>`. */
export const docEmbedHash = (path: string): string => EMBED + enc(path)

/** The document of an embedded address; null when the address is not one. */
export function parseDocEmbed(h: string): string | null {
  if (!h.startsWith(EMBED)) return null
  const path = dec(h.slice(EMBED.length))
  return path || null
}

/** History-state key that remembers the hash a pushed entry came from (see `pushRoute`/`backTo`). */
const FROM = 'mFrom'

/** The hash that the current entry was pushed from, where `history.back()` leads; null when that is not known. */
export function cameFrom(): string | null {
  const from = (window.history.state as Record<string, unknown> | null)?.[FROM]
  return typeof from === 'string' ? from : null
}

/**
 * Forward navigation: pushes `r`'s hash and records on the new entry where it came from, so an in-app back to that
 * parent can pop this entry (as the iOS back swipe does) instead of pushing another one.
 */
export function pushRoute(r: MobileRoute): void {
  const from = window.location.hash
  const to = toHash(r)
  if (to === from) return
  window.location.hash = to
  window.history.replaceState({ ...(window.history.state ?? {}), [FROM]: from }, '')
}

/**
 * In-app back to `parent`: when the current entry was pushed from the parent (or from `same`, other hashes of the
 * same screen), pop it, so the in-app back and the history back land on the same entry. Otherwise (e.g. after a
 * reload on a deep hash) replace the entry with the parent.
 */
export function backTo(parent: MobileRoute, ...same: MobileRoute[]): void {
  const from = (window.history.state as Record<string, unknown> | null)?.[FROM]
  if ([parent, ...same].some((r) => toHash(r) === from)) window.history.back()
  else window.location.replace(toHash(parent))
}

/**
 * In-app back for screens reached from several places (a conversation, an inbox item, all conversations): to wherever
 * the entry was pushed from; `fallback` when that is not known (opened from a notification, or after a reload).
 */
export function goBack(fallback: MobileRoute): void {
  const from = (window.history.state as Record<string, unknown> | null)?.[FROM]
  if (typeof from === 'string') window.history.back()
  else window.location.replace(toHash(fallback))
}

/** Replaces the current hash and keeps where the entry came from (a new conversation got its id). */
export function replaceRoute(r: MobileRoute): void {
  const from = (window.history.state as Record<string, unknown> | null)?.[FROM]
  window.location.replace(toHash(r))
  if (typeof from === 'string') window.history.replaceState({ ...(window.history.state ?? {}), [FROM]: from }, '')
}
