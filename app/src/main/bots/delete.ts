import { AdminError } from '../admin/admin'
import type { DeleteBotPreview, DeleteBotResult } from '../../shared/bots'
import type { BotDeps } from './deps'
import { MAIN_BOT } from '../../shared/main-bot'
import { assertBotNotShared } from '../share-lock'
import { assertNotDefault } from './guard'

const settle = async <T>(p: Promise<T>): Promise<T | null> => p.then((v) => v, () => null)

/** What the delete dialog lists under "Deleted"; every source is best-effort (null = unknown, the text drops the number). */
export async function deletePreview(d: BotDeps, name: string, kanbanTasks: (name: string) => Promise<number>): Promise<DeleteBotPreview> {
  const n = assertNotDefault(name)
  const [sessions, jobs, profiles, platforms, kanban] = await Promise.all([
    settle(d.admin.sessionCount(n)),
    settle(d.cron.cronJobs(n)),
    settle(d.admin.profiles()),
    settle(d.admin.messagingPlatforms(n)),
    settle(kanbanTasks(n))
  ])
  const row = profiles?.find((p) => p.name === n)
  return {
    id: n,
    displayName: row?.displayName || n,
    sessions,
    cronJobs: (jobs ?? []).filter((j) => !j.profile || j.profile === n).map((j) => ({ id: j.id, name: j.name || j.id })),
    skills: row ? row.skillCount : null,
    channels: (platforms ?? []).filter((p) => p.enabled).map((p) => ({ platform: p.id, label: p.name || p.id })),
    alias: row?.hasAlias === true,
    kanbanTasks: kanban
  }
}

/**
 * The irreversible delete. Only a non-default bot that exists, only when the typed name is exactly its id (main checks
 * again: the renderer's check is not trusted), and only where bot writes are allowed. Then the app forgets its prefs.
 */
/** `beforeDelete` clears app-side state the bot owns (its browser logins, relay secret, views) once every check passed. */
export async function deleteBot(d: BotDeps, name: string, typedName: string, after?: () => void, beforeDelete?: (profile: string) => Promise<void>): Promise<DeleteBotResult> {
  const n = assertNotDefault(name)
  if (typeof typedName !== 'string' || typedName.trim() !== n) throw new AdminError('http', 'bots.typedNameMismatch')
  await d.guard()
  if (!(await d.admin.profiles()).some((p) => p.name === n)) throw new AdminError('notfound', 'bots.noSuchBot')
  // Before anything of the bot's is cleared: a bot that has shares (stopped ones too) stays.
  assertBotNotShared(n)
  await beforeDelete?.(n)
  const r = await d.admin.deleteProfile(n)
  const p = d.prefs.get()
  d.prefs.set({
    hiddenBots: p.hiddenBots.filter((x) => x !== n),
    ...(p.primaryBot === n ? { primaryBot: MAIN_BOT } : {}),
    pausedBots: Object.fromEntries(Object.entries(p.pausedBots).filter(([x]) => x !== n))
  })
  after?.()
  return r
}

/** `<name>-<YYYY-MM-DD>.tar.gz` where the user saves it; null = the save dialog was cancelled. */
export async function exportBot(d: BotDeps, name: string, pickPath: (suggested: string) => Promise<string | null>): Promise<{ archive: string } | null> {
  const n = assertNotDefault(name)
  const day = new Date((d.now ?? Date.now)())
  const stamp = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`
  const out = await pickPath(`${n}-${stamp}.tar.gz`)
  if (!out) return null
  await d.guard()
  return d.admin.exportProfile(n, out)
}
