import { isMap, isScalar, isSeq, parseDocument, type Document, type YAMLSeq } from 'yaml'
import { AdminError } from './admin'
import { EngineHttpError, type EngineHttp } from '../engine-api/http'

type Http = Pick<EngineHttp, 'get' | 'send'>

const KEY = 'command_allowlist'
const BAD_YAML = 'admin.configBroken'
const NOT_LIST = 'admin.allowlistNotList'

interface Parsed {
  doc: Document.Parsed
  seq: YAMLSeq | null
  entries: string[]
}

/** Parses the config text; throws (a Hungarian AdminError) when the document or the key is not safe to touch. */
function parse(text: string): Parsed {
  const doc = parseDocument(text)
  if (doc.errors.length > 0) throw new AdminError('http', BAD_YAML)
  if (doc.contents === null || doc.contents === undefined) return { doc, seq: null, entries: [] }
  if (!isMap(doc.contents)) throw new AdminError('http', BAD_YAML)
  const node = doc.get(KEY, true)
  if (node === undefined || node === null || (isScalar(node) && node.value === null)) return { doc, seq: null, entries: [] }
  if (!isSeq(node) || !node.items.every((i) => isScalar(i) && typeof i.value === 'string')) throw new AdminError('http', NOT_LIST)
  return { doc, seq: node, entries: node.items.map((i) => String((i as { value: unknown }).value)) }
}

/** Surgical edit: drop the matching `- item` lines of a block list. null when the layout is not that simple. */
function dropLines(text: string, p: Parsed, entry: string): string | null {
  if (!p.seq || p.seq.flow) return null
  const spans: [number, number][] = []
  for (const item of p.seq.items) {
    if (!isScalar(item) || item.value !== entry) continue
    const range = item.range
    if (!range) return null
    const start = text.lastIndexOf('\n', range[0] - 1) + 1
    const nl = text.indexOf('\n', range[1])
    const end = nl === -1 ? text.length : nl + 1
    if (!/^[ \t]*-[ \t]+$/.test(text.slice(start, range[0]))) return null
    // Nothing but a comment may follow the value on its line, and the value must sit on one line.
    if (text.slice(range[0], range[1]).includes('\n')) return null
    if (!/^[ \t]*(#[^\n]*)?\r?\n?$/.test(text.slice(range[1], end))) return null
    spans.push([start, end])
  }
  let out = text
  for (const [s, e] of spans.reverse()) out = out.slice(0, s) + out.slice(e)
  if (p.seq.items.length === spans.length) {
    // Emptied: `command_allowlist:` (null) becomes `command_allowlist: []`.
    const m = /^([ \t]*command_allowlist[ \t]*:)[ \t]*(#[^\r\n]*)?(\r?\n|$)/m.exec(out)
    if (!m) return null
    out = out.slice(0, m.index) + `${m[1]} []${m[2] ? ` ${m[2]}` : ''}${m[3]}` + out.slice(m.index + m[0].length)
  }
  return out
}

/** Reads and trims `command_allowlist` of a profile through `/api/config/raw`. Nothing else in the file changes. */
export function createAllowlist(http: Http) {
  const q = (profile: string) => ({ profile })
  const load = async (profile: string): Promise<string> => {
    const r = await http.get<{ yaml?: string }>('/api/config/raw', q(profile))
    return typeof r?.yaml === 'string' ? r.yaml : ''
  }

  /** A profile without a readable config (404, e.g. a fresh one or an older server) has no allowlist: []. */
  async function get(profile: string): Promise<string[]> {
    let text: string
    try {
      text = await load(profile)
    } catch (e) {
      if (e instanceof EngineHttpError && e.status === 404) return []
      if (e instanceof EngineHttpError) throw new AdminError('http', 'admin.engineHttp', { status: e.status })
      throw e
    }
    return parse(text).entries
  }

  async function remove(profile: string, entry: string): Promise<string[]> {
    const text = await load(profile)
    const p = parse(text)
    if (!p.entries.includes(entry)) return p.entries
    const want = p.entries.filter((e) => e !== entry)
    let next = dropLines(text, p, entry)
    if (next === null) {
      p.seq!.items = p.seq!.items.filter((i) => !(isScalar(i) && i.value === entry))
      next = p.doc.toString({ lineWidth: 0 })
    }
    // Safety net: the new text must parse, hold exactly the wanted list and leave every other key as it was.
    const check = parse(next)
    const before = p.doc.toJS() as Record<string, unknown>
    const after = check.doc.toJS() as Record<string, unknown>
    const { [KEY]: _a, ...restBefore } = before
    const { [KEY]: _b, ...restAfter } = after
    if (JSON.stringify(check.entries) !== JSON.stringify(want) || JSON.stringify(restBefore) !== JSON.stringify(restAfter)) {
      throw new AdminError('http', 'admin.configUnsafe')
    }
    await http.send('PUT', '/api/config/raw', { yaml_text: next, profile }, q(profile))
    return want
  }

  return { get, remove }
}
