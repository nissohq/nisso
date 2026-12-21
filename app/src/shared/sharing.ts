// What a share is: a bot of the owner's that a guest may talk to, with what the owner allowed it. Shared (main and
// renderer): no Node imports.

/** Whose memory the guest's bot uses: the owner's bot's (and may write into it), the same but only reading, or its own. */
export type ShareMemory = 'shared' | 'read' | 'own'

/** The daily limit that is none. The most an older guest's app takes for a limit, so it needs nothing new of it. */
export const UNLIMITED = 1_000_000
export const isUnlimited = (limit: number): boolean => limit >= UNLIMITED

export interface ShareRules {
  memory: ShareMemory
  guestMcp: boolean
  folder: { path: string; write: boolean } | null
  /** Counts only with a folder: the terminal is locked into that. */
  terminal: boolean
  webSearch: boolean
  /** Names of the source bot's MCP servers. */
  mcp: string[]
  /** Messages a day; `UNLIMITED` for no limit. */
  dailyLimit: number
}

export type ShareState = 'preparing' | 'ready' | 'stopped' | 'ending'

export interface Share extends ShareRules {
  id: string
  guestId: string
  sourceProfile: string
  profile: string
  revision: number
  state: ShareState
  /** Why it is stopped, or what still holds up its ending: an error's message (`errorMessage` translates it). */
  reason: string | null
  /** What the guest is called in the bot's prompt. */
  guestName?: string
  /** Grows when the bot's prompt changes (the memory mode, the guest's name). The engine keeps the old prompt in an old
   * conversation, so one begun under another number must not be resumed. */
  promptRevision?: number
  /** While it is ending: whether its profile goes too. */
  deleteProfile?: boolean
}

/** The engine profile of a share. The owner's own bot may be called share-anna. */
export const SHARE_PROFILE = /^share-[0-9a-f]{16}$/

/**
 * The owner's own bots out of a list of profiles (names, or anything with a `name`): a share's profile is not one of
 * them. The one place that decides it; only names that match SHARE_PROFILE go, so a bot of the owner's called
 * share-anna stays.
 */
export function ownProfiles<T extends string | { name: string }>(list: readonly T[]): T[] {
  return list.filter((p) => !SHARE_PROFILE.test(typeof p === 'string' ? p : p.name))
}

/** The built-in tools these rules allow; the engine refuses every other one. The MCP servers' come on top. */
export function toolsOf(r: ShareRules): string[] {
  const tools = ['clarify', 'skills_list', 'skill_view', 'memory_search', 'recall']
  if (r.memory !== 'read') tools.push('memory_save', 'memory_retract', 'daily_log')
  if (r.folder) {
    tools.push('read_file', 'search_files')
    if (r.folder.write) tools.push('write_file', 'patch')
    if (r.terminal) tools.push('terminal', 'process_manage')
  }
  if (r.webSearch) tools.push('web_search', 'web_extract')
  return tools
}
