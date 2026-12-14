/** One part of what a guest's approval would allow. `name`: an argument's. Every text went through `visible`. */
export interface AskedPart {
  kind: 'tool' | 'command' | 'argument' | 'reason'
  name?: string
  text: string
  /** Host or file names in it that mix alphabets: one letter may be another's double. */
  mixed?: string[]
}

/** Longest text, of all parts together, that inbox shows, in characters. */
export const ASKED_MAX = 4000

// Control, format, private and unassigned characters, separators, whatever renders as nothing, marks piled on a mark,
// and the two signs this function writes itself.
const UNSEEN = /[^\P{C}\n]|[\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\p{Me}⠀⏎␠]|(?! )\p{Zs}|(?<=\p{M})\p{M}/gu

const escaped = (c: string): string => {
  const hex = c.codePointAt(0)!.toString(16).toUpperCase()
  return hex.length > 4 ? `\\u{${hex}}` : `\\u${hex.padStart(4, '0')}`
}

/** The text with nothing in it that the eye misses: unseen characters escaped, line breaks marked, long blanks counted. */
export function visible(text: string): string {
  return text
    .replace(UNSEEN, escaped)
    .replace(/\n(?: *\n)+|\n/g, (m) => {
      const n = m.split('\n').length - 1
      return n > 2 ? `⏎×${n}\n` : '⏎\n'.repeat(n)
    })
    .replace(/ {9,}/g, (m) => `␠×${m.length}`)
}

/** A letter that is not a plain Latin one (accents are no alphabet of their own). */
export const FOREIGN = /(?![^\P{Script=Latin}\uFF21-\uFF5A])\p{L}/u
/** Cyrillic and Greek letters that nobody takes for Latin ones. */
const DISTINCT = /[бгджзийлфцчшщъыэюяΔΘΛΞΠΣΦΨΩδθλξπφψ]/iu
const UNIT = /^\p{N}+[µμ]\p{Script=Latin}{1,2}$/u

const lettersOf = (s: string): string[] => s.match(/\p{L}/gu) ?? []

/** The names in a text that are written in more than one alphabet. */
function mixedNames(text: string): string[] {
  const out = new Set<string>()
  for (const [word] of text.matchAll(/[\p{L}\p{M}\p{N}._-]+/gu)) {
    if (UNIT.test(word)) continue
    if (/\p{Script=Cyrillic}/u.test(word) && /\p{Script=Greek}/u.test(word)) out.add(word)
    const letters = lettersOf(word)
    const other = letters.filter((c) => FOREIGN.test(c)).length
    if (other === 0 || other === letters.length) continue
    // отчёт.pdf: a whole part in letters that are seen to be foreign is no trap
    const trap = word.split(/[._-]/).some((part) => {
      const own = lettersOf(part)
      const strange = own.filter((c) => FOREIGN.test(c)).length
      return strange > 0 && (strange < own.length || !DISTINCT.test(part))
    })
    if (trap) out.add(word)
  }
  return [...out] // all of them: one could hide behind others
}

/** Keys of an approval's params that say nothing of what runs, or that have a part of their own. */
const NOT_ARGUMENTS = new Set([
  'session_id', 'request_id', 'gateway_session_id', 'choices', 'allow_permanent', 'allow_session', 'smart_denied', 'pattern_key', 'pattern_keys', 'timeout_s', 'kind',
  'tool_name', 'command', 'description', 'args', 'arguments'
])

/** All that an approval's params, as the engine sent them, say of what it would allow. A key we do not know is shown as an argument. */
export function askedParts(params: Record<string, unknown> | null | undefined): AskedPart[] {
  const p = params ?? {}
  const out: AskedPart[] = []
  const add = (kind: AskedPart['kind'], value: unknown, name?: string): void => {
    if (value === undefined || value === null || value === '') return
    const named = name === undefined ? {} : { name: visible(name) }
    const text = visible(typeof value === 'string' ? value : JSON.stringify(value))
    const mixed = mixedNames(`${named.name ?? ''} ${text}`)
    out.push({ kind, ...named, text, ...(mixed.length ? { mixed } : {}) })
  }
  add('tool', p.tool_name)
  add('command', p.command)
  for (const key of ['args', 'arguments']) {
    const v = p[key]
    if (v && typeof v === 'object' && !Array.isArray(v)) for (const [k, x] of Object.entries(v)) add('argument', x, k)
    else add('argument', v, key)
  }
  for (const [k, v] of Object.entries(p)) if (!NOT_ARGUMENTS.has(k)) add('argument', v, k)
  add('reason', p.description)
  return out
}

/** The parts as far as ASKED_MAX reaches. */
export function cutParts(parts: AskedPart[]): { asked: AskedPart[]; cut?: true } {
  const asked: AskedPart[] = []
  let left = ASKED_MAX
  for (const p of parts) {
    left -= p.name?.length ?? 0
    if (p.text.length <= left) asked.push(p)
    else {
      const { mixed, ...rest } = p
      if (left > 0) asked.push({ ...rest, text: p.text.slice(0, left), ...(mixed ? { mixed: mixed.slice(0, 5) } : {}) })
      return { asked, cut: true }
    }
    left -= p.text.length
  }
  return { asked }
}

/** The engine masks what looks like a secret (agent/redact.py) and cuts long arguments (tools/mcp/handlers.py), also in what runs. */
const MASK = /\*{3}|\[REDACTED|«redacted|[^\n]{6}\.{3}[^\n]{4}|^\.{3} \[arguments truncated\]/m

export const hidesSome = (parts: AskedPart[]): boolean => parts.some((p) => MASK.test(p.text) || MASK.test(p.name ?? ''))
