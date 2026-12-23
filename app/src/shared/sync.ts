/**
 * Nisso on two machines (spec 2026-12-12): the shapes the sync hub (on the VPS), its clients and the UI share.
 * No Node imports: the renderer reads these types too.
 */

/**
 * Bumped whenever a hub route or a document format changes incompatibly, or a kind of document is new: an older hub drops
 * what it does not know, and the sender would take it as agreed. Both sides must match (§12). 2: the projects. 3: a job's home (`home`, `homeEpoch` in the cron docs,
 * spec 2026-12-18): an older machine would run the jobs by the selection and refuse the docs, so both pause until both
 * are updated.
 */
export const SYNC_PROTOCOL = 3

/** What every sync request says about the machine that sends it (§12, version skew). */
export interface SyncVersion {
  protocol: number
  /** The app version (package.json). Versions that differ only in the UI keep syncing. */
  app: string
  /** The engine core pack id (`e-0.23.6-0.9.1-core-3`); 'none' when no pack is installed. */
  core: string
}

/** Why two machines refuse to sync: null when they may. */
export type SkewReason = 'protocol' | 'core' | null

/** The sync's state as Settings › Home and the machine switcher show it. */
export interface SyncStatus {
  /** Shared mode with a paired VPS. */
  paired: boolean
  /** The machine that answers: the Mac, or the VPS (its own web UI). */
  here: 'mac' | 'vps'
  /** The other machine answered lately (on the Mac: the last request reached the VPS). */
  reachable: boolean
  /** The two Nissos may not sync (§12): the UI offers "update the VPS". */
  skew: SkewReason
  /** When the VPS last answered (ms, this Mac's clock); null: never. */
  lastContact: number | null
  /** The hub clock minus this machine's clock (ms), measured on every request. */
  clockOffset: number | null
  /** Phase 1: bots were copied once when the VPS was added; later edits do not travel yet. */
  configSync: boolean
  /** An import on this Mac is not over: the bots' files and memories wait for its end, not for the other machine. */
  importing?: boolean
  /** The other machine's open inbox items at its last answer (the switcher's small count, §10); null: unknown. */
  otherWaiting?: number | null
  /** §7 shared memory: 'on' rows travel, 'waiting' they wait for the other machine, 'differs' the two use another
   * memory (§7.5), 'off' this machine uses no Nisso memory (only the memory files travel). */
  memorySync?: 'on' | 'waiting' | 'differs' | 'off'
  /** The selected machine: the one the switcher shows (spec 2026-12-18). Nothing runs or moves by it. */
  active?: 'mac' | 'vps' | null
}

/**
 * What a switch of the selected machine came to: always `moved` (the word an older phone app reads), the selection
 * made or, with the other machine away, only the screen changed. Nothing is paused, resumed or moved by it.
 */
export type SwitchResult = 'moved'

export const NOT_PAIRED: SyncStatus = { paired: false, here: 'mac', reachable: false, skew: null, lastContact: null, clockOffset: null, configSync: false }

/** §5.6: a file saved on both machines; the later save was kept, the other is in history. */
export interface ConflictView {
  id: number
  profile: string
  /** The file within the bot ("SOUL.md", "skills/x/SKILL.md", "env › OPENAI_API_KEY"); a project's name ('': deleted here). */
  file: string
  /** Not a bot's file, but a project, or a switch: of the projects, of bots answering each other, of the kanban. */
  about?: 'project' | 'projectsSwitch' | 'questionsSwitch' | 'kanbanSwitch' | 'owner'
  kept: 'mac' | 'vps' | null
  lost: 'mac' | 'vps' | null
  /** Hub time of the save that lost. */
  at: number
  /** Single env keys cannot be restored one by one. */
  restorable: boolean
}

/** §9: one MCP server of a bot and where it runs. */
export interface McpPlaceView {
  server: string
  /** "Only on this Mac": written `enabled: false` on the VPS. */
  macOnly: boolean
  /** Not placed yet, and it looks like it needs the Mac (a /Users/ path, osascript, localhost). */
  suggested: boolean
}
