import { IMPORT_PHASES, type ImportPhase, type ImportResult } from '../../shared/importer'
import { CAME_KEYS, isWholePhase, missingText, nameText, PHASE_KEYS, reasonKey, warningItem, warningText, type T } from './words'

export type ResultAgent = ImportResult['agents'][number]

/** Things that have the same to say about them, on one line. */
export interface Group {
  key: string
  text: string
  /** How many things it is about. 0: it is about the agent or the phase as a whole. */
  n: number
  /** Fewer than `n` when some were only counted. */
  items: string[]
}

function collect(rows: { key: string; phase: ImportPhase; text: string; n: number; item: string }[], t: T): Group[] {
  const groups = new Map<string, Group>()
  for (const r of [...rows].sort((a, b) => IMPORT_PHASES.indexOf(a.phase) - IMPORT_PHASES.indexOf(b.phase))) {
    const key = `${r.phase}:${r.key}`
    const g = groups.get(key) ?? { key, text: r.phase === 'agents' ? r.text : t('importer.result.row', { phase: t(PHASE_KEYS[r.phase]), text: r.text }), n: 0, items: [] }
    g.n += r.n
    if (r.item) g.items.push(r.item)
    groups.set(key, g)
  }
  return [...groups.values()]
}

/** What did not come, or not as a whole. */
export function skippedGroups(a: ResultAgent, t: T): Group[] {
  return collect(
    a.skipped.map((s) => {
      const key = reasonKey(s, a.name)
      const isWhole = isWholePhase(s, a.name)
      const name = isWhole ? '' : nameText(s, a.name, t)
      const item = name && s.missing?.length ? t('importer.result.missingKeys', { name, keys: s.missing.map((m) => missingText(m, t)).join(', ') }) : name
      // The count of one conversation is that of its messages.
      const n = isWhole ? (s.count ?? 0) : s.phase === 'conversations' && s.reason === 'tooBig' ? 1 : (s.count ?? 1)
      return { key, phase: s.phase, text: t(key), n, item }
    }),
    t
  )
}

export function warningGroups(a: ResultAgent, t: T): Group[] {
  return collect(
    // What there is to do about paused tasks stands in todoTexts.
    a.warnings.filter((w) => w.code !== 'tasksPaused').map((w) => {
      const item = warningItem(w, a.name, t)
      return { key: w.code, phase: w.phase, text: warningText(w.code, t), n: w.count ?? (item ? 1 : 0), item }
    }),
    t
  )
}

/** How many things stayed behind. What is here already, or came once instead of twice, did not. */
export const leftOut = (a: ResultAgent): number =>
  a.skipped.filter((s) => s.reason !== 'exists' && s.reason !== 'duplicate').reduce((n, s) => n + (s.phase === 'conversations' && s.reason === 'tooBig' ? 1 : (s.count ?? 1)), 0)

export function cameTexts(a: ResultAgent, t: T, many: (n: number) => Record<string, unknown>): string[] {
  return [...(a.persona ? [t('importer.came.persona')] : []), ...IMPORT_PHASES.flatMap((p) => (a.done[p] ? [t(CAME_KEYS[p], many(a.done[p]))] : []))]
}

/** What the user has to do before all of it works. */
export function todoTexts(r: ImportResult, t: T, many: (n: number) => Record<string, unknown>): string[] {
  const sum = (f: (a: ResultAgent) => number) => r.agents.reduce((n, a) => n + f(a), 0)
  const notPaused = sum((a) => a.warnings.filter((w) => w.code === 'notPaused').length)
  const paused = sum((a) => a.done.schedules ?? 0)
  const tasks = sum((a) => a.warnings.reduce((n, w) => n + (w.code === 'tasksPaused' ? (w.count ?? 0) : 0), 0))
  const telegram = r.agents.filter((a) => a.done.telegram).map((a) => a.name)
  const keyless = (a: ResultAgent) => a.skipped.filter((s) => s.phase === 'mcp' && s.reason === 'needsKeys').length
  const mcp = sum(keyless)
  return [
    ...(notPaused > 0 ? [t('importer.todo.notPaused', many(notPaused))] : []),
    ...(paused > 0 ? [t('importer.todo.schedules', many(paused))] : []),
    ...(tasks > 0 ? [t('importer.todo.tasks', many(tasks))] : []),
    ...(telegram.length ? [t('importer.todo.telegram', { names: telegram.join(', ') })] : []),
    ...(mcp > 0 ? [t(r.keys ? 'importer.todo.mcpNoKeyThere' : 'importer.todo.mcp', { ...many(mcp), names: r.agents.filter(keyless).map((a) => a.name).join(', ') })] : [])
  ]
}
