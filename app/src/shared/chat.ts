/** The stored conversation ids that the app works with; the engine itself takes more. */
export const SESSION_ID = /^[A-Za-z0-9_.:-]{1,200}$/

/** One row of `GET /api/sessions/{id}/messages` (the REST transcript). */
export interface StoredRow {
  id: number
  role: string
  content: string | null
  tool_calls: any
  tool_name: string | null
  tool_call_id: string | null
  reasoning?: string | null
  reasoning_content?: string | null
  reasoning_details?: unknown
  display_kind?: string | null
  display_content?: string | null
  timestamp: number
}

/** The largest file of a message: the same cap as the gateway's inline attachments. A shared bot has its own (UPLOAD_LIMIT). */
export const MAX_ATTACHED_BYTES = 16 * 1024 * 1024

/** Server requests that carry a password, secret, login or one-time code: answered only on the Mac, in an open session. */
export const SECRET_METHODS: ReadonlySet<string> = new Set(['sudo', 'secret', 'vault.unlock_prompt', 'vault.save_login', 'vault.code'])

/** A server-to-client request (`srq-…`): approval, clarify, sudo, secret. */
export interface ServerRequest {
  id: string
  method: 'approval' | 'clarify' | 'sudo' | 'secret' | string
  params: any
}

export interface OpenedSession {
  /** The stored (DB) session id: the only id the renderer ever sees. */
  storedId: string
  profile: string
  title: string | null
  /** Oldest first. */
  rows: StoredRow[]
  hasOlder: boolean
  running: boolean
  /** 'oldRules': a shared bot's conversation, begun under rules that have changed since. 'guest': a guest's, seen by the owner. */
  readOnly: false | 'elsewhere' | 'automatic' | 'oldRules' | 'guest'
  pending: ServerRequest[]
  /** A shared bot's conversation: it waits for an approval of the host's. */
  waiting?: boolean
  /** A lent bot's conversation in which the guest's own MCP servers were on offer (so it no longer writes to shared memory). */
  guestTools?: boolean
}

/** A skill the engine's background review created or changed after a turn of a conversation. */
export interface SessionSkill {
  name: string
  created: boolean
  /** Unix ms of the last change. */
  at: number
}

export interface OlderPage {
  /** Oldest first. */
  rows: StoredRow[]
  hasOlder: boolean
}

/** A live chat event, re-keyed from the runtime session id to the stored id. */
export type ChatEvent = { storedId: string; type: string; payload: any; seq?: number }

/** A ChatEvent of a shared bot's conversation only; payload GuestWaiting. Changes `OpenedSession.waiting`. */
export const GUEST_WAITING = 'guest.waiting'
export interface GuestWaiting {
  on: boolean
  /** The host did not answer in time. */
  unanswered?: boolean
}

/** A ChatEvent of a lent bot's conversation only, no payload: the guest's own tools are on offer in it from now on. */
export const GUEST_TOOLS = 'guest.tools'

/** A ChatEvent between this Mac's windows: the owner's message sent in one of them, for the others that show the conversation. */
export const SAID = 'user.said'
export interface Said {
  from: 'desktop' | 'edge'
  text: string
  files?: string[]
}

/** Chat connection state; 'off' while signed out. */
export type ChatStatus = 'connecting' | 'live' | 'reconnecting' | 'unsupported' | 'off'

export interface SessionsQuery {
  /** Default: 'default' (the main agent). */
  profile?: string
  /** Full-text search instead of the recent list. */
  q?: string
  offset?: number
  /** Bot runs (kanban/cron/subagent) instead of conversations. */
  automatic?: boolean
}

/** A session list read and what it found: `starting` = the engine's session store is not initialized yet (the list
 * is empty for now), `busy` = the store stayed busy through the retries (empty, try again). */
export interface SessionsPage {
  sessions: SessionListItem[]
  state: 'ready' | 'starting' | 'busy'
}

/** Where a stored session comes from: the conversation it was branched from, or an older id of the same conversation. */
export interface SessionOrigin {
  id: string
  branch: boolean
}

export interface SessionListItem {
  id: string
  title: string | null
  preview: string | null
  /** unix seconds */
  lastActive: number | null
  source: string | null
  profile: string
  /** Every stored id of this conversation (the engine rotates the id when it compresses a long chat). */
  lineage?: string[]
  /** Where the row's conversation comes from; missing or null: from no other. `unknown`: that has not been read. */
  origin?: SessionOrigin | 'unknown' | null
  /** Kept on top of the sidebar (the engine `pinned` flag, shared with the desktop app). */
  pinned?: boolean
  /** unix seconds; set for runs (Runs: start time and duration). */
  startedAt?: number | null
  /** unix seconds; null = still running. */
  endedAt?: number | null
  /** The engine `end_reason` of an ended session (an error-like one marks a failed run). */
  endReason?: string | null
}

/** Sidebar edits of a stored session (PATCH /api/sessions/{id}). */
export interface SessionPatch {
  title?: string
  pinned?: boolean
}

/** Sources whose transcripts are read-only automatic runs. */
export const AUTOMATIC_SOURCES = ['cron', 'cron_output', 'kanban', 'subagent', 'oneshot'] as const

/** Context window occupancy and session token totals (`session.usage`). */
export interface ChatUsage {
  /** Tokens in the context right now (0 = not measured yet). */
  contextUsed: number
  /** The model's context window (0 = unknown). */
  contextMax: number
  input: number
  output: number
  reasoning: number
  /** API calls in this session. */
  calls: number
  /** Prompt-cache hit share (0-100); absent when there is no data. */
  cacheHitPct?: number
  compressions: number
}

/** One row of the context breakdown (`session.context_breakdown`). */
export interface ContextCategory {
  id: string
  label: string
  tokens: number
}

export interface ContextBreakdownData {
  categories: ContextCategory[]
  contextUsed: number
  contextMax: number
  /** The occupancy is (partly) a local estimate, not the provider's count. */
  estimated: boolean
}

/** A slash command offered in the composer (`commands.catalog`). */
export interface SlashCommandInfo {
  /** Without the leading slash. */
  name: string
  description: string
  category: string
  kind: 'command' | 'skill'
  /** Takes an argument: picking it fills `/name ` instead of running it. */
  takesArg: boolean
  /** Usage hint, e.g. `/tools [list|disable|enable] [name...]`. */
  hint?: string
}

/** What running a slash command produced. */
export type SlashResult =
  | { kind: 'output'; text: string }
  /** Send `message` as the user's prompt (a skill or a `send` directive); `display` is the bubble text. */
  | { kind: 'send'; message: string; display?: string }
  /** Put `message` into the composer for the user to finish. */
  | { kind: 'prefill'; message: string }
