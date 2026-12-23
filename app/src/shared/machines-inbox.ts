import { groupInbox, type InboxItem } from './inbox'

/** Needs you of every machine of the owner in one list: what another machine's items are called here. */

/** What a machine says of itself to the owner's Mac (`GET /api/auth/machine`). */
export interface MachineState {
  v: 1
  /** The Nisso that runs there. */
  app: string
  /** A bot is at work: an update would cut it off. Null: not known now. */
  busy: boolean | null
  /** What waits for the owner there. */
  items: InboxItem[]
  /** Bot id -> its name, for the bots in `items` and `work`. */
  names: Record<string, string>
  /** Absent: an older one, or not read yet. */
  work?: OtherWork
}

/** A conversation and a task stay on their machine (two bots would do a task twice): the other one lists them only. */
export interface OtherSession {
  id: string
  profile: string
  title: string
  /** Unix seconds. */
  at: number
}
export interface OtherTask {
  board: string
  id: string
  title: string
  status: string
  assignee: string | null
}
export interface OtherWork {
  /** The newest ones. */
  sessions: OtherSession[]
  /** The open ones. */
  tasks: OtherTask[]
}

export interface OtherMachine {
  id: string
  kind: 'mac' | 'vps'
  items: InboxItem[]
  names: Record<string, string>
  work?: OtherWork
}

const MARK = '@'
/** The key of another machine's item in this one's lists; no key of an own item starts so. */
export const otherKey = (machine: string, key: string): string => `${MARK}${machine}|${key}`
export function readOtherKey(key: string): { machine: string; key: string } | null {
  const at = key.startsWith(MARK) ? key.indexOf('|') : -1
  return at > 1 ? { machine: key.slice(1, at), key: key.slice(at + 1) } : null
}

/** What the other machine opens for such a row: the key of an item, or one of these. */
const SESSION = 'open-session:'
const TASK = 'open-task:'
export const sessionKey = (s: Pick<OtherSession, 'id' | 'profile'>): string => `${SESSION}${s.profile}/${s.id}`
export const taskKey = (t: Pick<OtherTask, 'id' | 'board'>): string => `${TASK}${t.board}/${t.id}`
export function readOpenKey(key: string): { kind: 'session' | 'task'; of: string; id: string } | null {
  const kind = key.startsWith(SESSION) ? 'session' : key.startsWith(TASK) ? 'task' : null
  if (!kind) return null
  const rest = key.slice(kind === 'session' ? SESSION.length : TASK.length)
  const cut = rest.indexOf('/')
  return cut > 0 && cut < rest.length - 1 ? { kind, of: rest.slice(0, cut), id: rest.slice(cut + 1) } : null
}

/** What waits for the owner now, in the order of Needs you. */
export const waitingItems = (items: InboxItem[], nowS = Math.floor(Date.now() / 1000)): InboxItem[] => groupInbox(items, nowS).todo

/** The app's own word on the two machines is the same on both: shown once. */
/** What the two machines tell together: the same card on both. */
export const isShared = (i: InboxItem): boolean => i.kind === 'homebase' && i.key.startsWith('sync:')

/** The other machines' items as this one's lists show them: with their machine, and without what is here already. */
export function othersAsItems(own: InboxItem[], others: OtherMachine[]): InboxItem[] {
  const here = new Set(own.filter(isShared).map((i) => i.key))
  return others.flatMap((m) =>
    m.items
      .filter((i) => !(isShared(i) && here.has(i.key)))
      .map((i) => ({ ...i, key: otherKey(m.id, i.key), machine: { id: m.id, kind: m.kind, ...(m.names[i.who] ? { bot: m.names[i.who] } : {}) } }))
  )
}

/** This machine's items and what waits on the others. */
export function allItems(own: InboxItem[], others: OtherMachine[]): InboxItem[] {
  const more = othersAsItems(own, others)
  return more.length ? [...own, ...more] : own
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const MAX_ITEMS = 500

const isText = (v: unknown): v is string => typeof v === 'string'
function readWork(v: unknown): OtherWork | null {
  if (!isObject(v) || !Array.isArray(v.sessions) || !Array.isArray(v.tasks)) return null
  return {
    sessions: v.sessions.filter((s): s is OtherSession => isObject(s) && isText(s.id) && isText(s.profile) && isText(s.title) && typeof s.at === 'number').slice(0, MAX_ITEMS),
    tasks: v.tasks.filter((t): t is OtherTask => isObject(t) && isText(t.board) && isText(t.id) && isText(t.title) && isText(t.status) && (t.assignee === null || isText(t.assignee))).slice(0, MAX_ITEMS)
  }
}

/** The bots that a machine's lists name. */
export const botsOf = (items: InboxItem[], work: OtherWork | null | undefined): string[] => [
  ...new Set([...items.map((i) => i.who), ...(work?.sessions.map((s) => s.profile) ?? []), ...(work?.tasks.flatMap((t) => t.assignee ?? []) ?? [])])
]

/** What came from the other machine, which may run another version: whatever is not an item is left out. */
export function readMachineState(v: unknown): MachineState | null {
  if (!isObject(v) || !Array.isArray(v.items)) return null
  const items = v.items.filter((i): i is InboxItem => isObject(i) && typeof i.key === 'string' && typeof i.kind === 'string' && typeof i.title === 'string' && typeof i.who === 'string' && typeof i.at === 'number')
  const names = isObject(v.names) ? Object.fromEntries(Object.entries(v.names).filter((e): e is [string, string] => typeof e[1] === 'string')) : {}
  const work = readWork(v.work)
  return { v: 1, app: typeof v.app === 'string' ? v.app : '', busy: typeof v.busy === 'boolean' ? v.busy : null, items: items.slice(0, MAX_ITEMS), names, ...(work ? { work } : {}) }
}
