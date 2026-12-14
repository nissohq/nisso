/** Puts together what the user is told: the writers' reports, and what the stage could not bring. */
import { decodeError } from '../../shared/i18n/errors'
import type { AgentChoice, ImportPhase, ImportResult, ImportWarning, SkipReason } from '../../shared/importer'
import type { RunAgent } from './journal'
import type { WriterReport } from './stage'

/** A writer's report. Of phase `agents` also the bot. */
export interface PhaseReport extends Omit<WriterReport, 'warnings'> {
  warnings?: Omit<ImportWarning, 'phase'>[]
  bot?: string
  persona?: true
}
type Row = WriterReport['skipped'][number]

/** These writers begin anew after a stop, while those of memories and conversations report on all of their calls. */
const BEGINS_ANEW: readonly ImportPhase[] = ['skills', 'mcp', 'schedules', 'telegram']

/** The codes of `StageReport.problems` that are about one phase. The others are about the agent as a whole. */
const PROBLEM_PHASE: Record<string, ImportPhase> = { skills: 'skills', cron: 'schedules', memories: 'memories', nisso_memory: 'memories', hindsight: 'memories' }

export function isChosen(c: AgentChoice, phase: ImportPhase): boolean {
  if (phase === 'agents') return true
  if (phase === 'skills' || phase === 'mcp') return c[phase].length > 0
  return phase === 'conversations' ? c.conversations !== 'none' : c[phase]
}

/** Every phase's entries are replaced by this report, since it is about the whole phase. */
export function withReport(result: ImportResult, a: RunAgent, c: AgentChoice, phase: ImportPhase, report: PhaseReport): ImportResult {
  return change(result, a.id, (there) => {
    const r = BEGINS_ANEW.includes(phase) ? continued(there, phase, report) : report
    const fromStage = stageRows(a, c, phase).filter((s) => !r.skipped.some((o) => o.name === s.name && o.reason === s.reason))
    return {
      ...there,
      bot: r.bot ?? there.bot,
      ...(r.persona && { persona: r.persona }),
      done: { ...there.done, [phase]: r.done },
      skipped: [...there.skipped.filter((s) => s.phase !== phase), ...[...r.skipped, ...fromStage].map((s) => ({ phase, ...s }))],
      warnings: [...there.warnings.filter((w) => w.phase !== phase), ...(r.warnings ?? []).map((w) => ({ phase, ...w }))]
    }
  })
}

/** For the phases that nobody writes: what belongs there but has to be set up again. */
export function withChannels(result: ImportResult, a: RunAgent, c: AgentChoice): ImportResult {
  if (isChosen(c, 'telegram')) return result // they come with its report
  return change(result, a.id, (there) => ({ ...there, skipped: [...there.skipped.filter((s) => s.phase !== 'telegram'), ...stageRows(a, c, 'telegram').map((s) => ({ phase: 'telegram' as const, ...s }))] }))
}

/** The phase broke off; what came of it until then stays. */
/** What is told of a phase that broke off, by its error. Any other is `failed`. */
const REASONS: Partial<Record<string, SkipReason>> = { 'importer.newerVersion': 'newerVersion', 'importer.unreadable': 'unreadable', 'importer.engineTooOld': 'engineTooOld' }

export function withFailure(result: ImportResult, a: RunAgent, c: AgentChoice, phase: ImportPhase, e: unknown): ImportResult {
  const code = decodeError(e)?.code
  const reason = REASONS[code ?? ''] ?? 'failed'
  const row = { phase, name: phase === 'agents' ? a.name : phase, reason }
  // What the stage has to say of the phase is worth telling all the same.
  const isNew = result.agents.find((x) => x.id === a.id)?.done[phase] === undefined
  return change(isNew ? withReport(result, a, c, phase, { done: 0, skipped: [] }) : result, a.id, (there) => ({ ...there, skipped: [...there.skipped, row] }))
}

function change(result: ImportResult, id: string, fn: (a: ImportResult['agents'][number]) => ImportResult['agents'][number]): ImportResult {
  return { ...result, agents: result.agents.map((a) => (a.id === id ? fn(a) : a)) }
}

/** The report of a writer that began anew finds there what the call before brought: that is done, not `exists`. */
function continued(before: ImportResult['agents'][number], phase: ImportPhase, report: PhaseReport): PhaseReport {
  let ours = before.done[phase] ?? 0
  let moved = 0
  const there = before.skipped.filter((s) => s.phase === phase && s.reason === 'exists').map((s) => s.name)
  const skipped = report.skipped.filter((s) => {
    if (s.reason !== 'exists' || !ours) return true
    const at = there.indexOf(s.name)
    if (at >= 0) return there.splice(at, 1).length > 0
    ours--
    moved++
    return false
  })
  return { ...report, done: report.done + moved, skipped }
}

/** What the stage and the scan say about a phase. Nothing about what was not chosen. */
function stageRows(a: RunAgent, c: AgentChoice, phase: ImportPhase): Row[] {
  const rows: Row[] = []
  if (a.stage && isChosen(c, phase)) {
    for (const name of a.stage.problems) if ((PROBLEM_PHASE[name] ?? 'agents') === phase) rows.push({ name, reason: 'unreadable' })
    if (phase === 'skills') {
      for (const { skill, path } of a.stage.leftOut) {
        if (c.skills.some((s) => s === skill || skill.startsWith(`${s}/`))) rows.push({ name: path === 'SKILL.md' ? skill : `${skill}/${path}`, reason: 'unreadable' })
      }
    }
    for (const name of a.stage.notBrought) if (placeOf(name, c) === phase) rows.push({ name, reason: 'noCounterpart' })
  }
  if (phase === 'telegram') rows.push(...a.channels.map((name): Row => ({ name, reason: 'setUpAgain' })))
  return rows
}

/** The phase that a code or file name of `StageReport.notBrought` belongs to; null for an MCP server that was not chosen. */
function placeOf(name: string, c: AgentChoice): ImportPhase | null {
  const server = /^mcp_(?:oauth|fields):(.*)$/s.exec(name)?.[1]
  if (server !== undefined) return c.mcp.includes(server) ? 'mcp' : null
  if (['telegram_second_bot', 'telegram_allowed_by_name', 'telegram_groups'].includes(name)) return 'telegram'
  if (['extra_skills', 'personal_skills'].includes(name)) return 'skills'
  if (name.startsWith('memory/')) return 'memories'
  return name === 'session_store' ? 'conversations' : 'agents'
}
