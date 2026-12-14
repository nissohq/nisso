import { Brain, FileText, FilePen, Globe, Image, ListChecks, Plug, Search, Sparkles, Terminal, Users, Wrench, type LucideIcon } from 'lucide-react'
import { translateLive as tr } from '../../shared/i18n/errors'

export interface ToolKind {
  kind: string
  label: string
  icon: LucideIcon
}

interface Rule {
  kind: string
  label: string
  icon: LucideIcon
  re: RegExp
}

// Order matters: first match wins (e.g. `search_files` is a search, not a file read).
const RULES: Rule[] = [
  { kind: 'edit', label: 'chat.tool.edit', icon: FilePen, re: /write|edit|patch/ },
  { kind: 'search', label: 'chat.tool.search', icon: Search, re: /search|grep|find/ },
  { kind: 'read', label: 'chat.tool.read', icon: FileText, re: /read|view_file|file/ },
  { kind: 'shell', label: 'chat.tool.shell', icon: Terminal, re: /terminal|shell|bash|exec/ },
  { kind: 'web', label: 'chat.tool.web', icon: Globe, re: /web|browser|fetch|navigate|url|http/ },
  { kind: 'memory', label: 'chat.tool.memory', icon: Brain, re: /memory/ },
  { kind: 'skill', label: 'chat.tool.skill', icon: Sparkles, re: /skill/ },
  { kind: 'agent', label: 'chat.tool.agent', icon: Users, re: /delegate|agent|send_message/ },
  { kind: 'plan', label: 'chat.tool.plan', icon: ListChecks, re: /todo|plan/ },
  { kind: 'image', label: 'chat.tool.image', icon: Image, re: /image|vision/ }
]

export function kindOf(name: string): ToolKind {
  const n = name.toLowerCase()
  const mcp = /^mcp[_-]+([^_-]+)/.exec(n)
  if (mcp) return { kind: 'mcp', label: tr('chat.tool.mcp', { name: mcp[1] }), icon: Plug }
  for (const r of RULES) if (r.re.test(n)) return { kind: r.kind, label: tr(r.label), icon: r.icon }
  return { kind: 'other', label: name.replace(/_+/g, ' ').trim() || tr('chat.tool.other'), icon: Wrench }
}

/** The (up to) 3 most frequent kinds; ties keep first-seen order. */
export function topKinds(steps: { name: string }[], max = 3): ToolKind[] {
  const m = new Map<string, { k: ToolKind; n: number }>()
  for (const s of steps) {
    const k = kindOf(s.name)
    const key = k.kind === 'other' ? `other:${k.label}` : k.kind
    const e = m.get(key)
    if (e) e.n++
    else m.set(key, { k, n: 1 })
  }
  return [...m.values()].sort((a, b) => b.n - a.n).slice(0, max).map((e) => e.k)
}

export interface StepGroup<T> {
  kind: ToolKind
  steps: T[]
}

/** Consecutive steps of the same kind (and same label for unknown tools) collapse into one group. */
export function groupSteps<T extends { name: string }>(steps: T[]): StepGroup<T>[] {
  const out: StepGroup<T>[] = []
  for (const s of steps) {
    const kind = kindOf(s.name)
    const last = out[out.length - 1]
    if (last && last.kind.kind === kind.kind && last.kind.label === kind.label) last.steps.push(s)
    else out.push({ kind, steps: [s] })
  }
  return out
}
