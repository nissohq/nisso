import type { SessionListItem } from '../../shared/chat'
import { translateLive } from '../../shared/i18n/errors'
import type { ChatMessage, ToolPart } from '../chat/model'
import { basename } from '../viewers/paths'
import { hasKnownExt, urlTitle } from './links'

export type ArtifactKind = 'file' | 'image' | 'url' | 'html' | 'code'

/** Something a session produced that can open in the pane. */
export interface Artifact {
  /** Dedupe key: `file:<path>`, `image:<path>`, `url:<url>`, `code:<messageId>:<index>`. */
  key: string
  kind: ArtifactKind
  title: string
  path?: string
  url?: string
  code?: string
  language?: string
  messageId: string
  /** Unix milliseconds of the message that produced it (when known). */
  createdAt?: number
  /** A name for a code block: its file name, title/heading or first meaningful line (`title` stays `JSON · 42 sor`). */
  label?: string
  /** The bot (profile) whose session produced it; set by Published apps. */
  profile?: string
  /** Set by callers that list several sessions (Published apps). */
  sessionId?: string
  sessionTitle?: string
  /** As at `SessionListItem`. */
  sessionOrigin?: SessionListItem['origin']
}

/** Fenced blocks shorter than this many lines are not artifacts. */
export const MIN_CODE_LINES = 15

const WRITE_TOOLS = new Set(['write_file', 'patch'])
const FENCE = /^(`{3,}|~{3,})[ \t]*([\w+#.-]*)([^\n]*)\n([\s\S]*?)^\1[ \t]*$/gm
const URL_RE = /https?:\/\/[^\s<>()[\]{}"'`]+/gi
// A path starts the text or follows whitespace / an opening bracket or quote (not the middle of a url).
const PATH_RE = /(^|[\s([{"'`])((?:\/Users\/|~\/)[^\s<>()[\]{}"'`]+)/g
/** A readable name for a code block (null when nothing meaningful is found). */
export function codeLabel(info: string, body: string): string | null {
  const named = /(?:title|file|filename)=["']?([^"'\s]+)/i.exec(info)
  if (named) return named[1]
  const lines = body.split('\n').map((l) => l.trim()).filter(Boolean)
  const fileComment = /^(?:\/\/|#|--|\/\*|<!--)\s*(?:file(?:name)?:\s*)?([\w./-]+\.\w{1,6})\b/i.exec(lines[0] ?? '')
  if (fileComment) return fileComment[1]
  if (/^\s*[{[]/.test(body)) {
    try {
      const v = JSON.parse(body) as unknown
      const o = Array.isArray(v) ? v[0] : v
      const n = o && typeof o === 'object' ? (o as Record<string, unknown>).name ?? (o as Record<string, unknown>).title : undefined
      if (typeof n === 'string' && n.trim()) return n.trim().slice(0, 80)
    } catch {
      /* not plain JSON: fall through to the first line */
    }
  }
  const tag = /<title[^>]*>([^<]+)<\/title>/i.exec(body) ?? /<h[1-3][^>]*>([^<]+)<\/h[1-3]>/i.exec(body)
  if (tag) return tag[1].trim().slice(0, 80)
  const md = /^#{1,3}\s+(.+)$/m.exec(body)
  if (md) return md[1].trim().slice(0, 80)
  const line = lines.find((l) => l.replace(/[^\p{L}\p{N}]/gu, '').length >= 3 && !/^(<!doctype|<\/?(html|head|body|meta|link|style|script)\b|import |from )/i.test(l))
  return line ? line.slice(0, 80) : null
}

const TRAILING = /[.,;:!?]+$/

function pathArg(args: Record<string, unknown>): string | null {
  for (const k of ['path', 'file_path']) if (typeof args[k] === 'string' && args[k]) return args[k] as string
  return null
}

/** `image_path` of a tool result (an object, or JSON text). */
function resultImagePath(result: unknown): string | null {
  let v = result
  if (typeof v === 'string') {
    if (!v.includes('image_path')) return null
    try {
      v = JSON.parse(v)
    } catch {
      return null
    }
  }
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    const p = (v as Record<string, unknown>).image_path
    if (typeof p === 'string' && p) return p
  }
  return null
}

const isPaneUrl = (u: string) => /^https:\/\//i.test(u) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|[?#]|$)/i.test(u)

// Per-message results: applyEvent keeps the identity of every message it does not change, so while a
// reply streams only the last (copied) message is scanned again.
const perMessage = new WeakMap<ChatMessage, Artifact[]>()

/** One assistant message's artifacts, in order and deduplicated within the message. */
function messageArtifacts(m: ChatMessage): Artifact[] {
  const cached = perMessage.get(m)
  if (cached) return cached
  const out: Artifact[] = []
  const seen = new Set<string>()
  const add = (a: Artifact) => {
    if (seen.has(a.key)) return
    seen.add(a.key)
    out.push(m.createdAt === undefined ? a : { ...a, createdAt: m.createdAt })
  }
  let block = 0
  const codes: Artifact[] = []
  for (const p of m.parts) {
    if (p.type === 'tool-call') {
      const t = p as ToolPart
      const path = WRITE_TOOLS.has(t.toolName) ? pathArg(t.args) : null
      if (path) add({ key: `file:${path}`, kind: 'file', title: basename(path), path, messageId: m.id })
      for (const img of [t.imagePath, resultImagePath(t.result)]) {
        if (img) add({ key: `image:${img}`, kind: 'image', title: basename(img), path: img, messageId: m.id })
      }
      continue
    }
    if (p.type !== 'text') continue

    // Code blocks are cut out first (listed after the message's links); urls and paths come from the rest.
    const prose = p.text.replace(FENCE, (_all, _fence: string, lang: string, info: string, body: string) => {
      const index = block++
      const lines = body.replace(/\n$/, '').split('\n').length
      if (body.trim() && lines >= MIN_CODE_LINES) {
        const language = lang.toLowerCase()
        const label = codeLabel(info, body) ?? undefined
        const html = language === 'html' || language === 'htm'
        codes.push({
          key: `code:${m.id}:${index}`,
          kind: html ? 'html' : 'code',
          title: translateLive('artifacts.codeTitle', { name: language ? language.toUpperCase() : translateLive('artifacts.kind.code'), count: lines }),
          code: body,
          label,
          language: language || undefined,
          messageId: m.id
        })
      }
      return '\n'
    })

    for (const [raw] of prose.matchAll(URL_RE)) {
      const url = raw.replace(TRAILING, '')
      if (isPaneUrl(url)) add({ key: `url:${url}`, kind: 'url', title: urlTitle(url), url, messageId: m.id })
    }
    for (const match of prose.matchAll(PATH_RE)) {
      const path = match[2].replace(TRAILING, '')
      if (hasKnownExt(path)) add({ key: `file:${path}`, kind: 'file', title: basename(path), path, messageId: m.id })
    }
  }
  codes.forEach(add)
  perMessage.set(m, out)
  return out
}

/**
 * The artifacts of a transcript, in message order and deduplicated by key across messages (the first
 * mention wins): files written by `write_file` / `patch`, tool result images, localhost / https urls and
 * `/Users/…` / `~/…` paths with a known extension in the assistant's text, and fenced code blocks of at
 * least 15 lines (html ones as `html`). Each message is scanned once (cached by identity).
 */
export function extractArtifacts(msgs: ChatMessage[]): Artifact[] {
  const out: Artifact[] = []
  const seen = new Set<string>()
  for (const m of msgs) {
    if (m.role !== 'assistant') continue
    for (const a of messageArtifacts(m)) {
      if (seen.has(a.key)) continue
      seen.add(a.key)
      out.push(a)
    }
  }
  return out
}

/** The one name of an artifact, used by the chat panel and Published apps: the extracted label (file name, first comment,
 *  JSON name), else an HTML block's <title>, else the generic title ("SQL · 16 sor"). */
export function artifactTitle(a: Pick<Artifact, 'kind' | 'title' | 'label' | 'code'>): string {
  if (a.label) return a.label
  if (a.kind === 'html' && a.code) {
    const m = /<title[^>]*>([^<]{1,80})<\/title>/i.exec(a.code)
    if (m?.[1].trim()) return m[1].trim()
  }
  return a.title
}
