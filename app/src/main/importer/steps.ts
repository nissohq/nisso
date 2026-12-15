/** One phase of one agent: gives its writer what it needs from the stage, the scan and the writers before it. */
import fs from 'node:fs'
import { join } from 'node:path'
import * as z from 'zod'
import type { MemoryBackend } from '../../shared/engine'
import { decodeError, LocalizedError } from '../../shared/i18n/errors'
import type { AgentChoice, ImportPhase } from '../../shared/importer'
import type { BuiltinLayout } from '../engine/paths'
import type { BotMap } from './bot-map'
import type { ImportHelper } from './helper'
import { sourceBanks } from './hindsight'
import type { Journal } from './journal'
import type { PhaseReport } from './result'
import { botDir, nameParts, readStageJson, statNoLink, WriterStopped, type WriterReport } from './stage'
import type { Exported, Staging } from './staging'
import { writeAgent, type AgentDeps } from './write-agents'
import { writeConversations, type ConversationDeps } from './write-conversations'
import { writeMemories, type MemoryDeps } from './write-memories'
import { writeMcp, writeSchedules, writeTelegram, type McpDeps, type ScheduleDeps, type TelegramDeps } from './write-settings'
import { writeSkills } from './write-skills'
import { writeTasks } from './write-tasks'

const WRITERS = { writeAgent, writeSkills, writeMcp, writeSchedules, writeTasks, writeTelegram, writeMemories, writeConversations }
export type Writers = typeof WRITERS

/** Steps of an agent's writer that a repeated call does again and tells of anew. The others are only tried once, when the bot
 * is made. */
export const REDONE: readonly string[] = ['soul', 'model', 'appMcp', 'description', 'name', 'access']
const ONCE: readonly string[] = ['profile', 'channel', 'gateway', 'routine']

/** What the writers work with. Their own types say more about each. */
export interface StepDeps {
  layout: BuiltinLayout
  map: BotMap
  helper: ImportHelper
  admin: AgentDeps['admin'] & McpDeps['admin'] & TelegramDeps['admin']
  cron: ScheduleDeps['cron']
  createBot: AgentDeps['createBot']
  appMcp: AgentDeps['appMcp']
  http: ConversationDeps['http']
  /** `coreRunCli(layout, 300_000)`. */
  runCli: MemoryDeps['runCli']
  /** A client for `engine.hindsight(bot)`, and the bot's bank there. */
  hindsight(bot: string): ReturnType<MemoryDeps['target']>
  /** Bytes free on the disk of the engine's home. */
  freeSpace(): Promise<number>
  /** For tests. */
  writers?: Partial<Writers>
}

type Row = WriterReport['skipped'][number]

export interface Step {
  run: Journal
  staging: Staging
  phase: ImportPhase
  c: AgentChoice
  /** The agent's bot. In phase `agents` there is none yet. */
  bot: string
  /** In phase `memories`. */
  backend: MemoryBackend
  signal: AbortSignal
  progress(done: number, total: number): void
  /** Keeps `run` now. */
  save(): void
}

/** Whether the bot is still there. */
export const hasBot = (d: Pick<StepDeps, 'layout'>, bot: string | null): bot is string => bot !== null && fs.existsSync(botDir(d.layout, bot))

export async function writePhase(d: StepDeps, s: Step): Promise<PhaseReport> {
  const w = { ...WRITERS, ...d.writers }
  const { c, bot, run } = s
  const { source, keys } = run.choice
  const agent = run.agents.find((a) => a.id === c.id)!
  if (s.phase === 'conversations') return conversations(d, w, s)
  if (s.phase === 'tasks') return w.writeTasks({ layout: d.layout, map: d.map, helper: d.helper, sourceIds: run.sourceIds }, source, s.signal)
  const stage = await s.staging.stage(c, s.signal)
  switch (s.phase) {
    case 'agents': {
      const description = readStageJson(stage, 'config.json', z.object({ description: z.string() }))?.description ?? ''
      if (!agent.main && !agent.isNew && !hasBot(d, d.map.get(source, c.id))) {
        agent.isNew = true
        s.save()
      }
      const r = await w.writeAgent({ ...d, sourceIds: run.sourceIds, finishes: agent.isNew }, source, { ...agent, description }, c, stage)
      const before = run.result.agents.find((x) => x.id === c.id)!.warnings.filter((x) => x.phase === 'agents' && ONCE.includes(x.code) && !r.warnings.includes(x.code))
      return {
        bot: r.bot,
        // Of a new bot it goes without saying.
        ...(agent.main && c.persona && !r.warnings.includes('soul') && isFile(stage, 'SOUL.md') && { persona: true as const }),
        done: r.created || agent.isNew ? 1 : 0,
        skipped: r.created || agent.isNew || agent.main ? [] : [{ name: agent.name, reason: 'exists' }],
        warnings: [
          ...r.warnings.map((text) => {
            const [, code, detail] = /^([^:]*)(?::(.*))?$/s.exec(text)!
            return { name: agent.name, code: code as NonNullable<PhaseReport['warnings']>[number]['code'], ...(detail ? { detail } : {}) }
          }),
          ...before.map(({ name, code }) => ({ name, code }))
        ]
      }
    }
    case 'skills': {
      const { renames, ...report } = await w.writeSkills(stage, botDir(d.layout, bot), c.skills, keys, d.layout)
      agent.renames = renames
      // The writer takes one that is not in the stage for one that ships with the engine.
      const isLost = (id: string) => !agent.bundled.includes(id) && !isFile(stage, `skills/${id}/SKILL.md`)
      return { ...report, skipped: report.skipped.map((r) => (r.reason === 'exists' && isLost(r.name) ? { ...r, reason: 'unreadable' } : r)) }
    }
    case 'mcp':
      return w.writeMcp({ admin: d.admin, layout: d.layout, keys, usesSourcePath: agent.usesSourcePath }, stage, bot, c.mcp)
    case 'schedules':
      return w.writeSchedules({ cron: d.cron, layout: d.layout, sourcePath: source.path, skillNames: agent.renames }, stage, bot)
    case 'telegram':
      return w.writeTelegram({ admin: d.admin, layout: d.layout }, stage, bot, keys)
    case 'memories': {
      // Only agents that get their memories: a bank that they share with another one would not come at all.
      const ids = run.choice.agents.filter((a) => a.memories && run.result.agents.some((r) => r.id === a.id && r.bot)).map((a) => a.id)
      const banks = (await sourceBanks(source, ids)).filter((b) => b.agents[0].id === c.id)
      const writing = w.writeMemories(
        { layout: d.layout, backend: async () => s.backend, runCli: d.runCli, banks, target: () => d.hindsight(bot), cancelled: () => s.signal.aborted, onProgress: s.progress },
        stage,
        bot
      )
      // A bank that was never written to is not there at all, and then it cannot be read.
      const isEmptyBank = (r: Row) => agent.noFacts && r.reason === 'unreadable' && r.count === undefined && banks.some((b) => b.bankId === r.name)
      return adapted(writing, (report) => ({ ...report, skipped: report.skipped.filter((r) => !isEmptyBank(r)) }))
    }
  }
}

async function conversations(d: StepDeps, w: Writers, s: Step): Promise<PhaseReport> {
  const exported = await s.staging.sessions(s.c, s.signal)
  const readRetired = async () => new Set(await d.helper.retired(join(botDir(d.layout, s.bot), 'state.db'), s.signal))
  const retired = await readRetired().catch((e) => {
    // This is the bot's own database. Without it, deleted conversations could come back, and "unreadable" would be said of the old one.
    throw decodeError(e)?.code === 'importer.unreadable' ? new LocalizedError('importer.conversationsFailed') : e
  })
  const deps: ConversationDeps = {
    http: d.http,
    retired,
    retiredNow: readRetired,
    freeSpace: () => d.freeSpace(),
    onProgress: (done) => s.progress(done, exported.count),
    cancelled: () => s.signal.aborted
  }
  return adapted(w.writeConversations(deps, exported.file, s.bot), (report) => withUnreadable(report, exported))
}

/** The report as `fn` makes it, also that of a writer that stopped. */
async function adapted(writing: Promise<WriterReport>, fn: (r: WriterReport) => WriterReport): Promise<WriterReport> {
  try {
    return fn(await writing)
  } catch (e) {
    throw e instanceof WriterStopped ? new WriterStopped(e.errorCode, fn(e.report)) : e
  }
}

/** With the conversations that did not even get into the file. */
function withUnreadable(report: WriterReport, { failed, error }: Exported): WriterReport {
  const name = 'conversations' // as the writer calls those it only counts
  const isCount = (r: Row) => r.name === name && r.reason === 'unreadable'
  const all = failed + (report.skipped.find(isCount)?.count ?? 0)
  return {
    ...report,
    skipped: [...report.skipped.filter((r) => !isCount(r)), ...(all ? [{ name, reason: 'unreadable' as const, count: all }] : []), ...(error ? [{ name, reason: error }] : [])]
  }
}

function isFile(root: string, path: string): boolean {
  const parts = nameParts(path)
  const stat = parts && statNoLink(root, parts)
  return !!stat && stat !== 'missing' && stat.isFile()
}
