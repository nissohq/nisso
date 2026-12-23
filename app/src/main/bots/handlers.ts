import type { CreateBotInput, CreateBotResult } from '../../shared/bots'
import { LocalizedError } from '../../shared/i18n/errors'
import { IPC } from '../../shared/ipc'
import type { EngineAdmin } from '../admin/admin'
import { deleteBot, deletePreview } from './delete'
import type { BotDeps } from './deps'
import { botLifecycle } from './lifecycle'
import { pauseBot, resumeBot } from './pause'

export const botName = (v: unknown): string => {
  const s = typeof v === 'string' ? v.trim() : ''
  if (!s) throw new LocalizedError('bots.missingBot')
  return s
}

export interface BotWrites {
  deps: Omit<BotDeps, 'admin'> & { admin: BotDeps['admin'] & Pick<EngineAdmin, 'gatewayStart'> }
  create(input: CreateBotInput): Promise<CreateBotResult>
  /** Open kanban cards assigned to the bot (all boards). */
  kanbanTasks(name: string): Promise<number>
  afterDelete?(bot: string): void
  beforeDelete?(bot: string): Promise<unknown> | unknown
}

/** What needs no window: the Mac's table and a server's own (server/desk-handlers.ts) have the same. */
export function botWriteHandlers(w: BotWrites): Record<string, (...args: any[]) => unknown> {
  const d = w.deps
  return {
    [IPC.botLifecycle]: () => botLifecycle(d),
    [IPC.botPause]: async (n: string, interrupt?: boolean) => pauseBot(d, botName(n), interrupt === true),
    [IPC.botResume]: async (n: string) => resumeBot(d, botName(n)),
    [IPC.botGatewayStart]: async (n: string) => {
      await d.guard()
      const r = await d.admin.gatewayStart(botName(n))
      return { ok: true as const, already: r.already }
    },
    [IPC.botCreate]: async (input: CreateBotInput) => {
      if (!input || typeof input !== 'object') throw new LocalizedError('bots.invalidBot')
      return w.create(input)
    },
    [IPC.botDeletePreview]: async (n: string) => deletePreview(d, botName(n), w.kanbanTasks),
    [IPC.botDelete]: async (n: string, typed: string) =>
      deleteBot(d, botName(n), typeof typed === 'string' ? typed : '', () => w.afterDelete?.(botName(n)), async (profile) => void (await w.beforeDelete?.(profile)))
  }
}
