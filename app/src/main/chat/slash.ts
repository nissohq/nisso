import { IDENTITY } from '../../shared/identity'
import { tMain } from '../i18n'
import type { ChatUsage, SlashCommandInfo, SlashResult } from '../../shared/chat'

/** slash.exec / command.dispatch / context_breakdown can run an LLM call or a worker spawn. */
export const SLASH_TIMEOUT_MS = 180_000

export const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0)

export function toUsage(r: any): ChatUsage {
  const used = num(r?.context_used)
  const max = num(r?.context_max)
  return {
    contextUsed: max ? Math.min(used, max) : used,
    contextMax: max,
    input: num(r?.input),
    output: num(r?.output),
    reasoning: num(r?.reasoning),
    calls: num(r?.calls),
    ...(typeof r?.cache_hit_pct === 'number' ? { cacheHitPct: r.cache_hit_pct } : {}),
    compressions: num(r?.compressions)
  }
}

/** Desktop dispositions with no UI in this app (terminal-only, the voice button, the settings screen). */
const NO_SURFACE = new Set(['terminal', 'hidden', 'composer-voice', 'settings'])
/** The app does these itself (its own /new and /model, Stop, steering) or they would desync its session/transcript state. */
const APP_OWNED = new Set([
  'new', 'reset', 'clear', 'resume', 'branch', 'fork', 'model', 'profile', 'skin', 'wake', 'handoff', 'browser', 'journey',
  'pet', 'quit', 'exit', 'stop', 'steer', 'queue', 'q', 'btw', 'bg', 'background', 'undo', 'retry', 'compress', 'compact',
  'title', 'help', 'commands'
])
const HIDDEN_CATEGORIES = new Set(['Exit', 'TUI'])
/** The engine's category names → stable ids the renderer labels in the UI language (`chat.slash.category.<id>`). */
const CATEGORY_IDS: Record<string, string> = {
  Session: 'session',
  Configuration: 'configuration',
  Info: 'info',
  'Tools & Skills': 'tools',
  'Plugin commands': 'plugins',
  'User commands': 'user'
}
export const SKILL_CATEGORY = 'skills'

/** `Description (usage: /x <y>)`, in either language → description + hint. */
function splitHint(raw: string): { description: string; hint?: string } {
  // The engine's own texts name it; the app shows its own name.
  const desc = raw.replace(/Hermes(?: Agent)?/g, IDENTITY.productName)
  const m = /^(.*?)\s*\((?:használat|usage):\s*(.+)\)\s*$/isu.exec(desc) // i18n-ignore: parses the engine's own description text
  return m ? { description: m[1].trim(), hint: m[2].trim() } : { description: desc.trim() }
}

/** `commands.catalog` → the commands the app can run (category order kept), then the skills by name. */
export function toCommands(r: any): SlashCommandInfo[] {
  const meta: Record<string, { argument_mode?: string | null; desktop?: string | null }> =
    r?.commands && typeof r.commands === 'object' ? r.commands : {}
  const out: SlashCommandInfo[] = []
  const seen = new Set<string>()
  for (const cat of Array.isArray(r?.categories) ? r.categories : []) {
    if (typeof cat?.name !== 'string' || HIDDEN_CATEGORIES.has(cat.name)) continue
    for (const pair of Array.isArray(cat.pairs) ? cat.pairs : []) {
      const key = typeof pair?.[0] === 'string' ? pair[0] : ''
      const name = key.replace(/^\//, '')
      if (!name || seen.has(name) || APP_OWNED.has(name)) continue
      const m = meta[key]
      if (m?.desktop && NO_SURFACE.has(m.desktop)) continue
      seen.add(name)
      const desc = splitHint(typeof pair[1] === 'string' ? pair[1] : '')
      out.push({
        name,
        ...desc,
        category: CATEGORY_IDS[cat.name] ?? cat.name,
        kind: 'command',
        // Only a required `<arg>` waits for text; `[optional]` ones run as picked.
        takesArg: !!m?.argument_mode && !!desc.hint && /<[^>]+>/.test(desc.hint)
      })
    }
  }
  const descs = new Map<string, string>()
  for (const p of Array.isArray(r?.pairs) ? r.pairs : []) if (typeof p?.[0] === 'string' && typeof p?.[1] === 'string') descs.set(p[0], p[1])
  const skills = r?.skills && typeof r.skills === 'object' ? Object.keys(r.skills) : []
  for (const key of skills.sort((a, b) => a.localeCompare(b))) {
    const name = key.replace(/^\//, '')
    if (!name || seen.has(name)) continue
    seen.add(name)
    out.push({ name, description: descs.get(key) ?? '', category: SKILL_CATEGORY, kind: 'skill', takesArg: true })
  }
  return out
}

type Dispatch = SlashResult | { kind: 'alias'; target: string }

/** A command.dispatch-shaped reply (slash.exec returns one for some commands too); null for plain output. */
export function toDispatch(r: any): Dispatch | null {
  if (!r || typeof r !== 'object' || Array.isArray(r)) return null
  const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v : undefined)
  switch (r.type) {
    case 'alias':
      return typeof r.target === 'string' ? { kind: 'alias', target: r.target.replace(/^\//, '') } : null
    case 'exec':
    case 'plugin':
      return { kind: 'output', text: str(r.output) ?? tMain('chat.slash.noOutputParen') }
    case 'prefill':
      return typeof r.message === 'string' ? { kind: 'prefill', message: r.message } : null
    case 'send':
    case 'skill': {
      const message = str(r.message)
      if (!message) return null
      const display = str(r.display)
      return display ? { kind: 'send', message, display } : { kind: 'send', message }
    }
    default:
      return null
  }
}
