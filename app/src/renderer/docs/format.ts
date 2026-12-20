// Small display helpers of the Documents page.
import type { TFunction } from 'i18next'
import { DOC_COVERS, USER_AUTHOR } from '../../shared/docs'
import type { Lang } from '../../shared/i18n'
import { formatDate, formatTime } from '../../shared/i18n/format'
import { hueOf } from '../bots/BotAvatar'

/** "just now", "12 min ago", "today 2:10 PM", "yesterday", "Dec 6", "Dec 6, 2025" (ms epoch). */
export function whenLabel(ms: number | undefined, t: TFunction, lang: Lang, now: number = Date.now()): string {
  if (!ms) return ''
  const d = new Date(ms)
  const n = new Date(now)
  const diff = now - ms
  if (diff < 60_000) return t('docs.when.now')
  if (diff < 3_600_000 && diff >= 0) return t('docs.when.minutesAgo', { n: Math.floor(diff / 60_000) })
  const sameDay = (a: Date, b: Date) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate()
  if (sameDay(d, n)) return t('docs.when.today', { time: formatTime(d, lang) })
  const y = new Date(now - 86_400_000)
  if (sameDay(d, y)) return t('docs.when.yesterday')
  return formatDate(d, lang, d.getFullYear() === n.getFullYear() ? 'shortMonth' : 'shortYear')
}

/** History-panel time: "most", "14:20" (today), "ma 10:41" is avoided there; else the date. */
export function historyWhen(ms: number, t: TFunction, lang: Lang, now: number = Date.now()): string {
  const d = new Date(ms)
  const n = new Date(now)
  const today = d.getFullYear() === n.getFullYear() && d.getMonth() === n.getMonth() && d.getDate() === n.getDate()
  const w = whenLabel(ms, t, lang, now)
  return today && now - ms >= 3_600_000 ? formatTime(d, lang) : w
}

/** Author shown for a history/list entry: "You", a bot's display name, or "Unknown" (an unannounced change on disk). */
export function authorLabel(author: string | undefined, names: (n: string) => string, t: TFunction): string {
  if (!author || author === USER_AUTHOR) return t('docs.author.you')
  if (author === '?') return t('docs.author.unknown')
  return names(author)
}

/** "edited" / "you edited" / "created" (History). */
export function historyVerb(author: string, kind: string, t: TFunction): string {
  if (kind === 'stash') return t('docs.history.verb.stash')
  if (author === USER_AUTHOR) {
    if (kind === 'create') return t('docs.history.verb.youCreate')
    if (kind === 'restore') return t('docs.history.verb.youRestore')
    if (kind === 'merge') return t('docs.history.verb.youMerge')
    return t('docs.history.verb.youEdit')
  }
  if (kind === 'create') return t('docs.history.verb.botCreate')
  if (kind === 'restore') return t('docs.history.verb.botRestore')
  return t('docs.history.verb.botEdit')
}

export const extOf = (name: string): string => (name.includes('.') && !name.startsWith('.') ? name.slice(name.lastIndexOf('.')) : '')
export const stemOf = (name: string): string => {
  const e = extOf(name)
  return e ? name.slice(0, -e.length) : name
}
export const baseName = (p: string): string => p.split('/').filter(Boolean).pop() ?? p
export const parentOf = (p: string): string => {
  const i = p.lastIndexOf('/')
  return i <= 0 ? '/' : p.slice(0, i)
}

const IMG = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.heic', '.bmp'])
const SHEET = new Set(['.xlsx', '.xls', '.csv', '.numbers', '.ods'])

/** The glyph of a file without its own icon (the design uses these). */
export function glyphOf(name: string, isDir: boolean): string {
  if (isDir) return '▰'
  const e = extOf(name).toLowerCase()
  if (IMG.has(e)) return '▧'
  if (SHEET.has(e)) return '▦'
  if (e === '.md' || e === '.markdown' || e === '.txt') return '¶'
  if (e === '.pdf') return '▤'
  return '▫'
}

export const isImageName = (name: string): boolean => IMG.has(extOf(name).toLowerCase())

// ---- covers: front matter `cover: <name>` (a gradient) or a relative image path ----

const COVERS: Record<string, [number, number, number]> = {
  blue: [218, 232, 36],
  green: [160, 150, 145],
  rose: [335, 338, 340],
  night: [215, 212, 210],
  gold: [36, 38, 40],
  lilac: [262, 250, 300]
}
export const COVER_NAMES: string[] = [...DOC_COVERS]

/** The Hungarian cover names that versions up to 0.4.0 wrote into the documents: read for ever, never written again. */
const OLD_COVERS: Record<string, string> = { kek: 'blue', zold: 'green', rozsa: 'rose', ejjel: 'night', arany: 'gold', lila: 'lilac' }
/** A cover value with an old gradient name turned into its current one; anything else is returned as it is. */
export const coverName = (c: string | undefined): string | undefined => (c && Object.hasOwn(OLD_COVERS, c) ? OLD_COVERS[c] : c)

/** CSS background of a named gradient cover (bot-colour style hsl, no fixed palette). */
export function coverCss(name: string | undefined): string | null {
  if (!name) return null
  name = coverName(name)!
  const h = COVERS[name]
  if (!h) return null
  if (name === 'blue') return `linear-gradient(120deg, hsl(${h[0]} 57% 27%) 0%, hsl(${h[1]} 58% 60%) 45%, hsl(${h[2]} 64% 48%) 100%)`
  if (name === 'gold') return `linear-gradient(135deg, hsl(${h[0]} 64% 48%), hsl(${h[2]} 70% 70%))`
  if (name === 'night') return `linear-gradient(135deg, hsl(${h[0]} 42% 19%), hsl(${h[2]} 64% 50%))`
  return `linear-gradient(135deg, hsl(${h[0]} 40% 21%), hsl(${h[2]} 44% 43%))`
}

export const isCoverImage = (c: string | undefined): boolean => !!c && !COVERS[coverName(c)!] && /\.(png|jpe?g|gif|webp|svg)$/i.test(c)

/** A grid card's top: the cover, else a quiet tone (folders bluish). */
export function cardTop(cover: string | undefined, isDir: boolean, name: string): string {
  const c = coverCss(cover)
  if (c) return c
  if (isDir) return 'linear-gradient(135deg, color-mix(in srgb, var(--accent-blue) 10%, var(--card)), color-mix(in srgb, var(--accent-blue) 18%, var(--card)))'
  if (isImageName(name)) return `linear-gradient(135deg, hsl(36 64% 48%), hsl(38 70% 70%))`
  return 'color-mix(in srgb, var(--card) 60%, var(--background))'
}

/** The colour of an author dot (bots: their hue; the user: neutral). */
export function authorHue(author: string): number | null {
  if (!author || author === USER_AUTHOR || author === '?') return null
  return hueOf(author)
}

// ---- remembered titles/icons of documents seen in listings (for Favorites outside the current folder) ----

const META_KEY = 'nisso.docs.meta.v1'
type MetaMap = Record<string, { title?: string; icon?: string }>
let metaCache: MetaMap | null = null

export function rememberedMeta(): MetaMap {
  if (metaCache) return metaCache
  try {
    metaCache = JSON.parse(window.localStorage.getItem(META_KEY) ?? '{}') as MetaMap
  } catch {
    metaCache = {}
  }
  return metaCache ?? {}
}

export function rememberMeta(entries: { path: string; title?: string; icon?: string }[]): void {
  const m = rememberedMeta()
  let changed = false
  for (const e of entries) {
    if (!e.title && !e.icon) continue
    const cur = m[e.path]
    if (cur?.title === e.title && cur?.icon === e.icon) continue
    m[e.path] = { title: e.title, icon: e.icon }
    changed = true
  }
  if (!changed) return
  const keys = Object.keys(m)
  for (const k of keys.slice(0, Math.max(0, keys.length - 500))) delete m[k]
  try {
    window.localStorage.setItem(META_KEY, JSON.stringify(m))
  } catch {
    /* no storage */
  }
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!)

/** The page a document is printed from (PDF): its title line and the editor's own HTML of the body. */
export { printableDoc } from '../../shared/docs'
