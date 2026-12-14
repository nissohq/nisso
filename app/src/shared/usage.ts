// The subscription's usage windows, as the sidebar and the menu bar show them.
import type { ModelProviderOption, UsageWindow } from './admin'

/** The engine's usage window labels -> translation keys. */
export const WINDOW_LABEL_KEYS: Record<string, string> = {
  'Current session': 'shell.usage.window.session',
  'Current week': 'shell.usage.window.week',
  'Opus week': 'shell.usage.window.opus',
  'Sonnet week': 'shell.usage.window.sonnet'
}

/** The same in a word, for the sidebar's one line. */
export const WINDOW_SHORT_KEYS: Record<string, string> = {
  'Current session': 'shell.usage.short.session',
  'Current week': 'shell.usage.short.week',
  'Opus week': 'shell.usage.short.opus',
  'Sonnet week': 'shell.usage.short.sonnet'
}

export const isClaude = (p: ModelProviderOption): boolean => /anthropic|claude/i.test(`${p.slug} ${p.name}`)

/** The plan to show: Claude (Anthropic) when it reports usage, else the first provider that does. */
export function pickPlan(providers: ModelProviderOption[]): ModelProviderOption | null {
  const withUsage = providers.filter((p) => p.usage?.length)
  return withUsage.find(isClaude) ?? withUsage[0] ?? null
}

const rank = (w: UsageWindow) => (w.scope === 'model' ? 2 : /session|hour/i.test(w.label) ? 0 : 1)

/** The short (5-hour) window first, then the weekly one, then the model-family caps. */
export const sortWindows = (windows: UsageWindow[]): UsageWindow[] => [...windows].sort((a, b) => rank(a) - rank(b))

export type UsageLevel = 'ok' | 'warn' | 'bad'
export const usageLevel = (pct: number): UsageLevel => (pct >= 95 ? 'bad' : pct >= 80 ? 'warn' : 'ok')

/** Time left until `iso` as a translation; null when unknown or past. */
export function timeLeft(iso: string | null, now: number): { key: string; params: Record<string, number> } | null {
  if (!iso) return null
  const ms = new Date(iso).getTime() - now
  if (!Number.isFinite(ms) || ms <= 0) return null
  const min = Math.floor(ms / 60_000)
  const days = Math.floor(min / 1440), hours = Math.floor((min % 1440) / 60), mins = min % 60
  if (days > 0) return { key: 'shell.usage.left.daysHours', params: { days, hours } }
  if (hours > 0) return { key: 'shell.usage.left.hoursMins', params: { hours, mins } }
  return { key: 'shell.usage.left.mins', params: { mins: Math.max(1, mins) } }
}
