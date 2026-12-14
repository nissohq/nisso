// Markdown document helpers shared by main (listing metadata, history summaries) and the renderer (editor, conflict).
// Plain string work, no parser: the editor keeps every block it did not change byte-for-byte (see renderer/docs/preserve.ts).
import { parseDocument } from 'yaml'
import type { Lang } from './i18n'
import { formatNumber } from './i18n/format'
import { translateLive, liveLang, type ErrorT } from './i18n/errors'

// An optional UTF-8 BOM before the opening fence belongs to the front matter block (kept in `raw`).
const FM = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/

export const BOM = '\uFEFF'

export interface FrontMatter {
  /** The whole front matter block including the delimiters and its trailing newline; '' when there is none. */
  raw: string
  data: Record<string, unknown>
  body: string
}

export function splitFrontMatter(text: string): FrontMatter {
  const m = FM.exec(text)
  if (!m) return { raw: '', data: {}, body: text }
  let data: Record<string, unknown> = {}
  try {
    const v = parseDocument(m[1]).toJS()
    if (v && typeof v === 'object' && !Array.isArray(v)) data = v as Record<string, unknown>
  } catch {
    /* broken yaml: kept verbatim, read as empty */
  }
  return { raw: m[0], data, body: text.slice(m[0].length) }
}

/**
 * Sets (string) or removes (null) top-level front matter keys, keeping every other key, comment and the key order.
 * A document without front matter gets one only when something is set.
 */
export function patchFrontMatter(raw: string, patch: Record<string, string | null>): string {
  const m = raw ? FM.exec(raw) : null
  const doc = parseDocument(m ? m[1] : '')
  if (doc.errors.length) return raw // never rewrite yaml we cannot read
  for (const [k, v] of Object.entries(patch)) {
    if (v === null) doc.delete(k)
    else doc.set(k, v)
  }
  const bom = raw.startsWith(BOM) ? BOM : ''
  const eol = m && m[0].includes('\r\n') ? '\r\n' : '\n'
  // No line folding, no padding inside [a, b]: an icon change must not rewrite the other keys.
  const out = doc.contents && (doc.contents as { items?: unknown[] }).items?.length ? doc.toString({ lineWidth: 0, flowCollectionPadding: false }).replace(/\n$/, '') : ''
  if (!out || out === '{}') return bom
  return `${bom}---\n${out}\n---\n`.replace(/\r?\n/g, eol)
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined)

export interface DocMeta {
  title?: string
  icon?: string
  cover?: string
}

export function docMeta(text: string): DocMeta {
  const fm = splitFrontMatter(text)
  const h1 = /^#[ \t]+(.+?)[ \t#]*$/m.exec(fm.body.replace(/^\uFEFF/, ''))
  return { title: str(fm.data.title) ?? (h1 ? h1[1].trim() : undefined), icon: str(fm.data.icon), cover: str(fm.data.cover) }
}

/** Plain words of the body (front matter, code fences, link targets and markdown punctuation excluded). */
export function wordCount(text: string): number {
  const body = splitFrontMatter(text)
    .body.replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[#>*_`|~-]+/g, ' ')
  return body.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length
}

/** Data rows of the tables in the body, or null when tables are not the bulk of it. */
export function tableRows(text: string): number | null {
  const lines = splitFrontMatter(text).body.split(/\r?\n/).filter((l) => l.trim())
  const rows = lines.filter((l) => /^\s*\|.*\|\s*$/.test(l))
  if (rows.length < 4 || rows.length * 2 < lines.length) return null
  return rows.filter((l) => !/^\s*\|[\s:|-]+\|\s*$/.test(l)).length - 1
}

/** "1 240" (Hungarian thousands with a no-break space) / "1,240" (English): the language's Intl grouping, from 1 000 up. */
export const groupedNumber = (n: number, lang: Lang = liveLang()): string => formatNumber(n, lang, { useGrouping: 'always' })

/** "3 rows" / "1,240 words", in the live UI language unless `t` / `lang` say otherwise. */
export function docSizeLabel(text: string, t: ErrorT = translateLive, lang: Lang = liveLang()): string {
  const rows = tableRows(text)
  return rows !== null ? t('docs.size.rows', { count: rows, n: groupedNumber(rows, lang) }) : t('docs.size.words', { count: wordCount(text), n: groupedNumber(wordCount(text), lang) })
}

// ---- blocks: the units of the conflict view and the history summaries ----

export interface Unit {
  /** The source text of the unit, without its trailing blank lines. */
  text: string
  /** The whitespace after it (up to the next unit). */
  sep: string
}

const LINE_ITEM = /^\s*(\||[-*+][ \t]|\d+[.)][ \t]|>)/

/**
 * Splits a markdown body into units: blank-line separated paragraphs, except that table rows, list items and quote
 * lines are one unit each, and a fenced code block is one unit. Joining `text + sep` of all units gives the input back.
 */
export function units(body: string): Unit[] {
  const out: Unit[] = []
  const lines = body.split(/(?<=\n)/)
  let i = 0
  const lead = /^\s*$/
  let prefix = ''
  while (i < lines.length && lead.test(lines[i])) prefix += lines[i++]
  let cur: string[] = []
  const flush = () => {
    if (!cur.length) return
    const joined = cur.join('')
    const m = /(\r?\n)*$/.exec(joined)!
    out.push({ text: joined.slice(0, joined.length - m[0].length), sep: m[0] })
    cur = []
  }
  while (i < lines.length) {
    const l = lines[i]
    if (/^\s*(```|~~~)/.test(l)) {
      flush()
      const fence = /^\s*(```|~~~)/.exec(l)![1]
      cur.push(l)
      i++
      while (i < lines.length) {
        cur.push(lines[i])
        if (lines[i].trim().startsWith(fence)) {
          i++
          break
        }
        i++
      }
      while (i < lines.length && lead.test(lines[i])) cur.push(lines[i++])
      flush()
      continue
    }
    if (lead.test(l)) {
      if (cur.length) cur.push(l)
      else if (out.length) out[out.length - 1].sep += l
      else prefix += l
      i++
      continue
    }
    if (cur.length && (LINE_ITEM.test(l) || lead.test(cur[cur.length - 1]) || LINE_ITEM.test(cur[0]))) flush()
    cur.push(l)
    i++
  }
  flush()
  if (prefix && out.length) out[0] = { text: prefix + out[0].text, sep: out[0].sep }
  else if (prefix) out.push({ text: '', sep: prefix })
  return out
}

export type DiffRow =
  | { kind: 'same'; a: Unit; b: Unit }
  | { kind: 'diff'; a: Unit | null; b: Unit | null }

/** Unit-level alignment of two bodies (LCS on the unit text); neighbouring removals and additions pair up as one row. */
/** Above this many LCS cells the middle of a diff is compared coarsely (one block of changes): keeps saves linear-ish. */
export const DIFF_CELLS_MAX = 1_000_000

/**
 * Unit-level alignment of two bodies (LCS on the unit text); neighbouring removals and additions pair up as one row.
 * The common head and tail are matched first; a middle too big for the LCS becomes one changed stretch.
 */
export function diffUnits(a: Unit[], b: Unit[]): DiffRow[] {
  let head = 0
  while (head < a.length && head < b.length && a[head].text === b[head].text) head++
  let tail = 0
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail].text === b[b.length - 1 - tail].text) tail++
  const rows: DiffRow[] = []
  for (let k = 0; k < head; k++) rows.push({ kind: 'same', a: a[k], b: b[k] })
  const ma = a.slice(head, a.length - tail)
  const mb = b.slice(head, b.length - tail)
  rows.push(...diffMiddle(ma, mb))
  for (let k = tail; k > 0; k--) rows.push({ kind: 'same', a: a[a.length - k], b: b[b.length - k] })
  return rows
}

function diffMiddle(a: Unit[], b: Unit[]): DiffRow[] {
  const n = a.length
  const m = b.length
  const rows: DiffRow[] = []
  let ra: Unit[] = []
  let rb: Unit[] = []
  const pair = () => {
    const k = Math.max(ra.length, rb.length)
    for (let x = 0; x < k; x++) rows.push({ kind: 'diff', a: ra[x] ?? null, b: rb[x] ?? null })
    ra = []
    rb = []
  }
  if (n * m > DIFF_CELLS_MAX) {
    ra = a
    rb = b
    pair()
    return rows
  }
  const L: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0))
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = a[i].text === b[j].text ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1])
  let i = 0
  let j = 0
  while (i < n || j < m) {
    if (i < n && j < m && a[i].text === b[j].text) {
      pair()
      rows.push({ kind: 'same', a: a[i], b: b[j] })
      i++
      j++
    } else if (j < m && (i >= n || L[i][j + 1] >= L[i + 1][j])) rb.push(b[j++])
    else ra.push(a[i++])
  }
  pair()
  return rows
}

/** Rebuilds a body from the rows, taking side 'a' or 'b' of each diff row. */
export function mergeRows(rows: DiffRow[], pick: (index: number) => 'a' | 'b'): string {
  let out = ''
  rows.forEach((r, i) => {
    const u = r.kind === 'same' ? r.a : pick(i) === 'a' ? r.a : r.b
    if (!u) return
    out += u.text + (u.sep || '\n\n')
  })
  return out
}

/** "Goals, Channels (+1 paragraph)": the sections a change touched, for the History list. */
export function changeSummary(before: string, after: string, t: ErrorT = translateLive): string {
  const a = units(splitFrontMatter(before).body)
  const b = units(splitFrontMatter(after).body)
  const rows = diffUnits(a, b)
  const sections = new Set<string>()
  let heading = ''
  let added = 0
  let removed = 0
  for (const r of rows) {
    const u = r.kind === 'same' ? r.b : r.b ?? r.a
    const h = u && /^#{1,6}[ \t]+(.+?)[ \t#]*$/.exec(u.text.split('\n')[0])
    if (h) heading = h[1]
    if (r.kind === 'diff') {
      sections.add(heading || t('docs.change.intro'))
      if (r.a && !r.b) removed++
      if (r.b && !r.a) added++
    }
  }
  if (!sections.size) {
    const fa = splitFrontMatter(before).raw
    const fb = splitFrontMatter(after).raw
    return fa !== fb ? t('docs.change.cover') : ''
  }
  const extra = [added ? t('docs.change.added', { count: added }) : '', removed ? t('docs.change.removed', { count: removed }) : ''].filter(Boolean).join(', ')
  const names = [...sections].slice(0, 3).join(', ')
  return extra ? `${names} (${extra})` : names
}
