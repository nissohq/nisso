/** What a run has to remember to go on after a quit. Names, codes and counts only: never a key, nor the text of a memory or
 * a message. Keys are read from the source again when the staging has to be made anew. */
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import * as z from 'zod'
import { IMPORT_PHASES, type ImportAgent, type ImportChoice, type ImportHindsight, type ImportResult, type ImportWarning, type SkipReason } from '../../shared/importer'
import type { StateFile } from '../state-file'
import { logFailure } from './stage'

const Strings = z.array(z.string())
const Phase = z.enum(IMPORT_PHASES)

const Agent = z.object({
  id: z.string(),
  main: z.boolean(),
  name: z.string(),
  channels: Strings,
  /** Chosen skills that ship with the engine, so that they are not in the stage. */
  bundled: Strings,
  /** MCP servers that need the old install's folder. */
  usesSourcePath: Strings,
  /** Its Hindsight banks held nothing when the run began, or were never written to. */
  noFacts: z.boolean(),
  /** It had no bot when its writer began, so the bot is this run's, also when a crash hid how far that came. */
  isNew: z.boolean(),
  /** StageReport, once it was staged. */
  stage: z.object({ problems: Strings, leftOut: z.array(z.object({ skill: z.string(), path: z.string() })), notBrought: Strings }).nullable(),
  /** What `writeSkills` renamed, for the schedules. */
  renames: z.record(z.string(), z.string())
})

export const Source = z.strictObject({ kind: z.enum(['hermes', 'openclaw']), path: z.string() })
/** Also what the window may send. */
export const Choice = z.strictObject({
  source: Source,
  agents: z.array(
    z.strictObject({
      id: z.string(),
      persona: z.boolean(),
      skills: Strings,
      mcp: Strings,
      memories: z.boolean(),
      conversations: z.enum(['all', '90d', 'none']),
      automatic: z.boolean(),
      schedules: z.boolean(),
      /** A run from before there was this choice did not ask for them. */
      tasks: z.boolean().default(false),
      telegram: z.boolean()
    })
  ),
  keys: z.boolean()
})

const aString = (v: unknown) => typeof v === 'string'
const Result: z.ZodType<ImportResult> = z.object({
  keys: z.literal(true).optional(),
  agents: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      bot: z.string().nullable(),
      persona: z.literal(true).optional(),
      done: z.partialRecord(Phase, z.number()),
      skipped: z.array(z.object({ phase: Phase, name: z.string(), reason: z.custom<SkipReason>(aString), count: z.number().optional(), missing: Strings.optional() })),
      warnings: z.array(z.object({ phase: Phase, name: z.string(), code: z.custom<ImportWarning['code']>(aString), detail: z.string().optional(), count: z.number().optional() }))
    })
  )
})

const Journal = z.object({
  version: z.literal(1),
  /** Also the name of its staging folder. */
  runId: z.string().regex(/^[\w-]{8,64}$/),
  status: z.enum(['running', 'done', 'cancelled']),
  /** In milliseconds. "The last 90 days" are counted from here, so that a resumed run exports the same conversations. */
  startedAt: z.number(),
  choice: Choice,
  /** The ids of all agents of the source. */
  sourceIds: Strings,
  agents: z.array(Agent),
  phase: Phase.nullable(),
  /** `<agent>/<phase>`, for memories `<agent>/memories/<backend>`: brought, or given up. */
  finished: Strings,
  /** By the same names: how often, by code, a writer stopped without getting further than `passed`. */
  tries: z.record(z.string(), z.object({ passed: z.number(), counts: z.record(z.string(), z.number()) })),
  result: Result
})
export type Journal = z.infer<typeof Journal>
export type RunAgent = Journal['agents'][number]

/** For a choice whose agents are all in the scan. `facts`: what their Hindsight banks hold. */
export function newJournal(choice: ImportChoice, scan: ImportAgent[], facts: Record<string, ImportHindsight>, now: number): Journal {
  const chosen = choice.agents.map((c) => ({ c, found: scan.find((a) => a.id === c.id)! }))
  return {
    version: 1,
    runId: randomUUID(),
    status: 'running',
    startedAt: now,
    choice,
    sourceIds: scan.map((a) => a.id),
    agents: chosen.map(({ c, found: { id, main, name, channels, skills, mcp } }) => ({
      ...{ id, main, name, channels, isNew: false, stage: null, renames: {} },
      bundled: skills.filter((s) => s.bundled && c.skills.includes(s.id)).map((s) => s.id),
      usesSourcePath: mcp.filter((m) => m.usesSourcePath).map((m) => m.name),
      noFacts: facts[id]?.state === 'ready' && facts[id].count === 0
    })),
    phase: 'agents',
    finished: [],
    tries: {},
    result: { ...(choice.keys && { keys: true as const }), agents: chosen.map(({ found: { id, name } }) => ({ id, name, bot: null, done: {}, skipped: [], warnings: [] })) }
  }
}

/** The last run, or null. A file that is damaged or from a newer version is set aside as `<name>.damaged`. */
export function readJournal(file: StateFile): Journal | null {
  if (!file.exists()) return null
  const r = Journal.safeParse(file.read(null))
  if (r.success) return r.data
  try {
    fs.renameSync(file.path, `${file.path}.damaged`)
    console.error('Import: the journal cannot be read and was set aside')
  } catch (e) {
    logFailure('the journal cannot be read', e)
  }
  return null
}
