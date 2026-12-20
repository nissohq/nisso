// Markdown body -> top-level blocks with their exact source, and back. The editor keeps every block it did not change
// byte-for-byte: only blocks the user touched are re-serialised (see assemble()).
import remarkGfm from 'remark-gfm'
import remarkParse from 'remark-parse'
import { unified } from 'unified'

export interface SrcBlock {
  /** Exact source slice of the block. */
  src: string
  /** mdast type (heading, paragraph, list, …). */
  type: string
  /** False: the editor shows the block as raw markdown (it holds syntax the editor cannot round-trip). */
  supported: boolean
}

export interface SplitBody {
  /** Whitespace before the first block. */
  lead: string
  blocks: SrcBlock[]
  /** seps[i]: the text between blocks[i] and blocks[i + 1]. */
  seps: string[]
  /** Text after the last block. */
  trail: string
  /** A leading UTF-8 BOM (always written back first). */
  bom?: string
  /** The document's line ending: edited blocks and new separators use it too. */
  eol?: '\n' | '\r\n'
  /** Links that the document writes without brackets: their address -> how they stand there (`www.a.b`). */
  bare?: Map<string, string>
}

const BLOCK_OK = new Set(['heading', 'paragraph', 'list', 'blockquote', 'code', 'table', 'thematicBreak'])
const INNER_OK = new Set([
  'text', 'emphasis', 'strong', 'inlineCode', 'link', 'image', 'break', 'delete',
  'listItem', 'paragraph', 'list', 'heading', 'blockquote', 'code', 'tableRow', 'tableCell', 'thematicBreak'
])

interface MdNode {
  type: string
  children?: MdNode[]
  position?: { start: { offset?: number }; end: { offset?: number } }
  value?: string
  url?: string
  meta?: string | null
}

const parser = unified().use(remarkParse).use(remarkGfm)

/** The editor's own mark for an empty line or an empty list item: it writes it, so it must read it back. */
const EMPTY_LINE = /^<br\s*\/?\s*>$/i

/** An empty line on its own: html right in a list item or a quote, or the only thing in a paragraph. */
const isEmptyLine = (n: MdNode, parent: MdNode): boolean =>
  n.type === 'html' && EMPTY_LINE.test(n.value ?? '') && (parent.type !== 'paragraph' || parent.children?.length === 1)

/**
 * Links without brackets (https://…, www.…, <https://…>) are supported: the editor writes a pasted one as <https://…>, and
 * what it has written must not come back as raw text (`keepBareLinks` keeps the others as they are). Other html is not.
 */
function allSupported(n: MdNode, parent: MdNode): boolean {
  if (isEmptyLine(n, parent)) return true
  if (!INNER_OK.has(n.type)) return false
  // A fence info string beyond the language (```js title="a.js" {1,3}) is not kept by the serializer.
  if (n.type === 'code' && n.meta) return false
  return (n.children ?? []).every((c) => allSupported(c, n))
}

/** Text that reads like an html tag; an empty line and a link in angle brackets do not. */
const hasTag = (src: string): boolean => (src.match(/<\/?[a-z][^>]*>/gi) ?? []).some((t) => !EMPTY_LINE.test(t) && !/^<([a-z][a-z0-9+.-]{1,31}:[^\s<>]*|[^\s<>@/]+@[^\s<>]+)>$/i.test(t))

/** CRLF when most line breaks of the text are CRLF. */
export function eolOf(text: string): '\n' | '\r\n' {
  const crlf = text.split('\r\n').length - 1
  const lf = text.split('\n').length - 1
  return crlf > 0 && crlf * 2 >= lf ? '\r\n' : '\n'
}

export function splitBody(input: string): SplitBody {
  const bom = input.startsWith('\uFEFF') ? '\uFEFF' : ''
  // remark drops a BOM, so its offsets would be one off: parse without it and write it back first (assemble).
  const body = bom ? input.slice(1) : input
  const eol = eolOf(body)
  const tree = parser.parse(body) as MdNode
  const kids = (tree.children ?? []).filter((c) => c.position?.start.offset !== undefined && c.position?.end.offset !== undefined)
  if (!kids.length) return { lead: '', blocks: [], seps: [], trail: body, bom, eol }
  const blocks: SrcBlock[] = []
  const seps: string[] = []
  let prevEnd = 0
  let lead = ''
  kids.forEach((k, i) => {
    const s = k.position!.start.offset!
    const e = k.position!.end.offset!
    if (i === 0) lead = body.slice(0, s)
    else seps.push(body.slice(prevEnd, s))
    const src = body.slice(s, e)
    // Html, footnotes, definitions, math, [[wikilinks]] … stay raw.
    const supported =
      isEmptyLine(k, tree) || (BLOCK_OK.has(k.type) && !(k.type === 'code' && k.meta) && (k.children ?? []).every((c) => allSupported(c, k)) && !/(^|[^\\])\[\^|\[\[/.test(src) && !hasTag(src))
    blocks.push({ src, type: k.type, supported })
    prevEnd = e
  })
  const bare = new Map(linksIn(tree).filter((l) => !'[<'.includes(body[l.start])).map((l) => [l.url, body.slice(l.start, l.end)]))
  return { lead, blocks, seps, trail: body.slice(prevEnd), bom, eol, bare }
}

interface LinkAt {
  url: string
  start: number
  end: number
}

function linksIn(n: MdNode): LinkAt[] {
  const at = n.position
  const own = n.type === 'link' && n.url !== undefined && at?.start.offset !== undefined && at.end.offset !== undefined ? [{ url: n.url, start: at.start.offset, end: at.end.offset }] : []
  return [...own, ...(n.children ?? []).flatMap(linksIn)]
}

/** The serializer writes every link with brackets: those that the document had without any get their own form back. */
export function keepBareLinks(text: string, bare: Map<string, string> | undefined): string {
  if (!bare?.size) return text
  const links = linksIn(parser.parse(text) as MdNode)
  let out = text
  for (const l of [...links].reverse()) {
    const form = bare.get(l.url)
    const now = text.slice(l.start, l.end)
    // A link with words of its own is another one.
    if (form !== undefined && (now === `<${l.url.replace(/^mailto:/, '')}>` || now === `<${l.url}>` || now === `[${form}](${l.url})`)) out = out.slice(0, l.start) + form + out.slice(l.end)
  }
  // Text typed right behind a bare link would become a part of it.
  const urls = (ls: LinkAt[]) => JSON.stringify(ls.map((l) => l.url))
  return out === text || urls(linksIn(parser.parse(out) as MdNode)) === urls(links) ? out : text
}

/** One output block: either an original block reused verbatim (`orig` = its index) or new source text. */
export type OutBlock = { orig: number } | { src: string }

/** Above this many LCS cells, assemble() matches the middle by node identity only (linear). */
const ASSEMBLE_CELLS_MAX = 1_000_000

/**
 * Matches the editor's current top-level nodes to the nodes loaded from the original blocks (LCS on `eq`), reusing
 * the original source of every unchanged block and serialising only the rest. Separators between two original
 * blocks that are still neighbours are kept; others become one blank line (in the document's line ending).
 * The common head and tail are matched first; a huge middle falls back to identity matching (unchanged editor nodes
 * keep their object identity), so a save stays linear on big documents.
 */
export function assemble<T>(split: SplitBody, loaded: T[], current: T[], eq: (a: T, b: T) => boolean, serialize: (n: T) => string): string {
  const eol = split.eol ?? '\n'
  const toEol = (s: string) => (eol === '\n' ? s : s.replace(/\r?\n/g, eol))
  const n = current.length
  const m = loaded.length
  const out: OutBlock[] = []
  let head = 0
  while (head < n && head < m && eq(current[head], loaded[head])) out.push({ orig: head++ })
  let tail = 0
  while (tail < n - head && tail < m - head && eq(current[n - 1 - tail], loaded[m - 1 - tail])) tail++
  const ser = (x: T): OutBlock => ({ src: toEol(keepBareLinks(serialize(x).replace(/\n+$/, ''), split.bare)) })
  const cn = n - head - tail
  const cm = m - head - tail
  if (cn * cm > ASSEMBLE_CELLS_MAX) {
    const at = new Map<T, number>()
    for (let j = head; j < m - tail; j++) at.set(loaded[j], j)
    let last = head - 1
    for (let i = head; i < n - tail; i++) {
      const j = at.get(current[i])
      if (j !== undefined && j > last) {
        out.push({ orig: j })
        last = j
      } else out.push(ser(current[i]))
    }
  } else {
    const L: number[][] = Array.from({ length: cn + 1 }, () => new Array<number>(cm + 1).fill(0))
    for (let i = cn - 1; i >= 0; i--)
      for (let j = cm - 1; j >= 0; j--) L[i][j] = eq(current[head + i], loaded[head + j]) ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1])
    let i = 0
    let j = 0
    while (i < cn) {
      if (j < cm && eq(current[head + i], loaded[head + j]) && L[i][j] === L[i + 1][j + 1] + 1) {
        out.push({ orig: head + j })
        i++
        j++
      } else if (j < cm && L[i][j + 1] >= L[i + 1][j]) j++
      else out.push(ser(current[head + i++]))
    }
  }
  for (let k = tail; k > 0; k--) out.push({ orig: m - k })
  return render(split, out)
}

/**
 * As assemble(), but blocks may have changed places (a block moved or duplicated by a command): every current node that
 * is a loaded one (by identity, else by `eq`) is written from its original source, wherever it now stands. Separators
 * are kept only between blocks that are still neighbours in the original order.
 */
export function assembleAnyOrder<T>(split: SplitBody, loaded: T[], current: T[], eq: (a: T, b: T) => boolean, serialize: (n: T) => string): string {
  const eol = split.eol ?? '\n'
  const toEol = (s: string) => (eol === '\n' ? s : s.replace(/\r?\n/g, eol))
  const at = new Map<T, number>()
  loaded.forEach((n, j) => at.set(n, j))
  const used = new Set<number>()
  const out: OutBlock[] = current.map((c) => {
    let j = at.get(c)
    if (j === undefined) {
      const k = loaded.findIndex((l, i) => !used.has(i) && eq(c, l))
      j = k < 0 ? undefined : k
    }
    if (j !== undefined) {
      used.add(j)
      return { orig: j }
    }
    return { src: toEol(keepBareLinks(serialize(c).replace(/\n+$/, ''), split.bare)) }
  })
  return render(split, out)
}

function render(split: SplitBody, out: OutBlock[]): string {
  const eol = split.eol ?? '\n'
  let text = split.bom ?? ''
  out.forEach((b, k) => {
    if (k === 0) text += 'orig' in b && b.orig === 0 ? split.lead : ''
    else {
      const p = out[k - 1]
      text += 'orig' in p && 'orig' in b && b.orig === p.orig + 1 ? split.seps[p.orig] : eol + eol
    }
    text += 'orig' in b ? split.blocks[b.orig].src : b.src
  })
  const last = out.at(-1)
  if (!last) return (split.bom ?? '') + (split.blocks.length ? '' : split.trail)
  text += 'orig' in last && last.orig === split.blocks.length - 1 ? split.trail : eol
  return text
}
