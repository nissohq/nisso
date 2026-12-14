import { resolve } from 'node:path'
import * as z from 'zod'
import { PROFILE_ID } from '../../shared/bots'
import type { ImportSource } from '../../shared/importer'
import type { StateFile } from '../state-file'

/** Which bot an agent of a source became. It outlives a run, so that a later one fills the same bot. */
export interface BotMap {
  get(s: ImportSource, agent: string): string | null
  set(s: ImportSource, agent: string, bot: string): void
  /** Before the bot is made. A run that ends in the middle then knows that the bot is this agent's; `set` settles it. */
  begin(s: ImportSource, agent: string, bot: string): void
  pending(s: ImportSource, agent: string): string | null
  /** A bot got another id. */
  rename(from: string, to: string): void
  /** A bot was deleted: its agent gets a new one, and never another bot that is given the same id later. */
  remove(bot: string): void
  /** The agent's bot was deleted. */
  isGone(s: ImportSource, agent: string): boolean
}

const Entry = z.object({ bot: z.string().regex(PROFILE_ID), pending: z.boolean().optional(), gone: z.boolean().optional() })
type Entry = z.infer<typeof Entry>

const keyOf = (s: ImportSource, agent: string): string => JSON.stringify([s.kind, resolve(s.path), agent])

/** `file`: `<userData>/import-bots.json`. */
export function createBotMap(file: StateFile): BotMap {
  const read = (): Record<string, Entry> => {
    const raw = file.read<unknown>({})
    if (raw === null || typeof raw !== 'object') return {}
    return Object.fromEntries(Object.entries(raw).flatMap(([k, v]) => {
      const r = Entry.safeParse(v)
      return r.success ? [[k, r.data]] : []
    }))
  }
  const put = (s: ImportSource, agent: string, entry: Entry) => file.write({ ...read(), [keyOf(s, agent)]: entry }, 0o600)
  const find = (s: ImportSource, agent: string, pending: boolean) => {
    const e = read()[keyOf(s, agent)]
    return e && !e.gone && (e.pending ?? false) === pending ? e.bot : null
  }
  const change = (bot: string, to: Partial<Entry>) => {
    const all = Object.entries(read())
    const isIts = (e: Entry) => e.bot === bot && !e.gone
    if (all.some(([, e]) => isIts(e))) file.write(Object.fromEntries(all.map(([k, e]) => [k, isIts(e) ? { ...e, ...to } : e])), 0o600)
  }
  return {
    get: (s, agent) => find(s, agent, false),
    pending: (s, agent) => find(s, agent, true),
    set: (s, agent, bot) => put(s, agent, { bot }),
    begin: (s, agent, bot) => put(s, agent, { bot, pending: true }),
    rename: (from, to) => change(from, { bot: to }),
    remove: (bot) => change(bot, { gone: true }),
    isGone: (s, agent) => read()[keyOf(s, agent)]?.gone === true
  }
}
