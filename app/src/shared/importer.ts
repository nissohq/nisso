/** The import from another assistant on this Mac: what it can offer, what the user chose, and what came of it. */
import type { CreateStep } from './bots'

export type ImportKind = 'hermes' | 'openclaw'

export interface ImportSource {
  kind: ImportKind
  path: string
}

/** The agent's Hindsight memories. `none`: it has no Hindsight. `offline`: its server on this Mac does not answer, so it
 * can be tried again. `elsewhere`: its server is not on this Mac; it is never contacted, so trying again is no use.
 * `unreadable`: a bank of it cannot be read and trying again is no use (its server refuses the key, or it has a name that
 * is none); `count` is then of its other bank.
 * `ready`: `count` world and experience facts (observations are derived from those and never come along). A bank that
 * several agents use is counted with one of them only, the main one if it can be; the others can have 0. */
export interface ImportHindsight {
  state: 'none' | 'ready' | 'offline' | 'elsewhere' | 'unreadable'
  count: number
}

/** One agent of a source, as the scan finds it. */
export interface ImportAgent {
  id: string
  /** The source's main agent: it goes into the main bot, never into a new one. */
  main: boolean
  /** The id when the agent has no shown name. */
  name: string
  description: string
  hasSoul: boolean
  /** `bundled`: ships with the engine and nobody changed it, so it does not come along. */
  skills: { id: string; name: string; bundled: boolean }[]
  /** `usesSourcePath`: it names a place in the old install, so it needs that folder to stay. */
  mcp: { name: string; needsKeys: boolean; usesSourcePath: boolean }[]
  /** `files`: entries in the memory files. `nisso`: rows of an older Nisso memory. */
  memories: { files: number; nisso: number }
  sessions: { people: number; automatic: number; people90d: number }
  /** Why the conversations, or a part of them, cannot be read. The counts are then of what can be. */
  sessionsError: SessionsError | null
  schedules: number
  /** On all boards of the old install, told with its main agent; 0 with the others. */
  tasks: number
  /** The messaging channels in use ("telegram"), by name only. Nisso has none, so they never come: the phone app takes
   * their place. */
  channels: string[]
  /** Codes of the parts that could not be read (`config`, `memories`, `skills`, …). */
  problems: string[]
  /** Null until it was asked for. `scan` never asks: the list can be shown at once, and
   * `ImportHelper.hindsight(source, all ids)` fills this in. */
  hindsight: ImportHindsight | null
  /** Its bot was deleted in Nisso since an earlier run, so it is listed unticked. Only over IPC. */
  isGone?: boolean
  /** An earlier run made a bot for it that is still there, so it goes into that one. Only over IPC. */
  hasBot?: boolean
  /** The engine here cannot take memories into Nisso's own memory until it is updated. Only over IPC. */
  isMemoryTooOld?: boolean
}

/** Both are SkipReasons, so the result can say it as it is. */
export type SessionsError = 'newerVersion' | 'unreadable'

export interface AgentChoice {
  id: string
  persona: boolean
  skills: string[]
  mcp: string[]
  memories: boolean
  conversations: 'all' | '90d' | 'none'
  /** The runs without a person too. */
  automatic: boolean
  schedules: boolean
  /** The tasks of all boards, those of other agents too. Only of the main agent. */
  tasks: boolean
}

export interface ImportChoice {
  source: ImportSource
  agents: AgentChoice[]
  /** "Bring MCP keys too". */
  keys: boolean
}

/** In the order of a run: each one is done for all agents before the next begins. */
export const IMPORT_PHASES = ['agents', 'skills', 'mcp', 'schedules', 'tasks', 'memories', 'conversations'] as const
export type ImportPhase = (typeof IMPORT_PHASES)[number]

/** `exists`: the same thing is here. `ownKept`: the bot had something else in its place, which was left alone, so the old one
 * did not come. `exists` in phase `agents`: an earlier run made the bot, so its persona and settings were left alone. `filtered` of a schedule: a one-time job that has had its run; of memories: texts that read like planted instructions. `noCounterpart`: what `StageReport.notBrought` names. `setUpAgain`: a job of a source whose jobs are only named.
 * `channels` in phase `agents`: one of `ImportAgent.channels`, by its name.
 * `engineTooOld`: the engine has to be updated before it can take Nisso's own memories from an import.
 * `unreadable`: what `problems` and `SessionsReport.failed` name. `failed` with the phase as its name ("skills", or the
 * agent's name in phase `agents`): the phase broke off, and what it had brought until then is in `done`. `offline`, `elsewhere`, `unreadable` of Hindsight
 * memories: the ImportHindsight state of that name. */
export type SkipReason =
  | 'exists'
  | 'ownKept'
  | 'duplicate'
  | 'filtered'
  | 'tooBig'
  | 'deletedHere'
  | 'needsKeys'
  | 'newerVersion'
  | 'unreadable'
  | 'offline'
  | 'elsewhere'
  | 'noCounterpart'
  | 'setUpAgain'
  | 'channels'
  | 'engineTooOld'
  | 'failed'

/** What to tell of things that came. WriterWarning in main/importer/stage.ts says what each one means. */
export type ItemWarningCode =
  | 'usesSourcePath'
  | 'modelCleared'
  | 'fieldsDropped'
  | 'notPaused'
  | 'replacedStock'
  | 'renamed'
  | 'nameClash'
  | 'dateDropped'
  | 'labelsDropped'
  | 'noCounterpart'
  | 'detached'
  | 'partial'
  | 'tasksPaused'
  | 'unassigned'

/** What is missing on a bot, in phase `agents`: a step of its creation, `description`, its shown `name`, or a set of tools
 * that is not here (`toolset`, by name in `detail`). `access` is its tools as a whole.
 * `mcpLimit`: the old agent could use only some MCP servers, this one (`detail`) among them; the bot can use all it has.
 * `mainToolsKept`: the main bot kept its own tools, which differ from the old agent's. */
export type AgentWarningCode = CreateStep | 'description' | 'name' | 'toolset' | 'mcpLimit' | 'mainToolsKept'

export interface ImportWarning {
  phase: ImportPhase
  /** The agent's name in phase `agents`. */
  name: string
  code: ItemWarningCode | AgentWarningCode
  detail?: string
  count?: number
}

/** Names, counts and codes only: never a key, nor the text of a memory or a message. */
export interface ImportResult {
  /** The keys were asked for: one that did not come was not in the old assistant either. */
  keys?: true
  agents: {
    id: string
    name: string
    /** The bot it became, or null when none was made. */
    bot: string | null
    /** The main bot got the old personality. */
    persona?: true
    /** In phase `agents`: 1 when a new bot was made for it. A phase that was not chosen is not there. */
    done: Partial<Record<ImportPhase, number>>
    /** `missing` of `needsKeys`: names of the values or files that did not come, never a value. */
    skipped: { phase: ImportPhase; name: string; reason: SkipReason; count?: number; missing?: string[] }[]
    warnings: ImportWarning[]
  }[]
}

export interface ImportState {
  /** `waiting`: the run goes on by itself, see `waitingFor`. */
  status: 'idle' | 'running' | 'waiting' | 'done' | 'cancelled'
  /** Of `waiting` only: why, as a code of the error texts: `importer.engineAway`, `moving` (of the home),
   * `memoryNotReady`, `diskFull`, `engineMissing`, `memoriesFailed` or `conversationsFailed`. */
  waitingFor: string | null
  phase: ImportPhase | null
  /** The id of the agent at hand. */
  agent: string | null
  /** In phases `memories` and `conversations`: pieces of this agent that are through, whether they came or not. In the
   * others: agents. `total` is 0 until it is known. */
  done: number
  total: number
  /** Grows while the run goes on, and stays after its end, also a cancelled one. */
  result: ImportResult | null
}
