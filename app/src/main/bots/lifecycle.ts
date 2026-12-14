import type { BotLifecycle } from '../../shared/bots'
import type { PausedBot } from '../prefs'
import type { BotDeps } from './deps'

export function lifeOf(name: string, entry: PausedBot | undefined, gatewayRunning: boolean): BotLifecycle {
  return { name, paused: !!entry, pausedAt: entry ? entry.at : null, pausedJobs: entry ? [...entry.jobs] : [], gatewayRunning }
}

/** Every profile's gateway state (`/api/profiles`) with the pause the app stored; a deleted profile's pause is forgotten. */
export async function botLifecycle(d: Pick<BotDeps, 'admin' | 'prefs'>): Promise<BotLifecycle[]> {
  const profiles = await d.admin.profiles()
  const paused = d.prefs.get().pausedBots
  const names = new Set(profiles.map((p) => p.name))
  if (profiles.length > 0 && Object.keys(paused).some((n) => !names.has(n))) {
    d.prefs.set({ pausedBots: Object.fromEntries(Object.entries(paused).filter(([n]) => names.has(n))) })
  }
  return profiles.map((p) => lifeOf(p.name, paused[p.name], p.gatewayRunning === true))
}
