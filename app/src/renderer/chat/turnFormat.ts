import { liveLang, translateLive as tr } from '../../shared/i18n/errors'
import { formatNumber } from '../../shared/i18n/format'
/** `1 p 01 mp` / `42 mp`; null when the duration is not known. */
export function formatTurnDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return tr('chat.turn.seconds', { s })
  return tr('chat.turn.minSec', { m: Math.floor(s / 60), s: String(s % 60).padStart(2, '0') })
}

/** Live counter `0:42`. */
export function formatClock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

/** `850 tokens`, `12.4k tokens`. */
export function formatTokens(n: number): string {
  if (n < 1000) return tr('chat.turn.tokens', { n })
  return tr('chat.turn.kTokens', { n: fixed(n / 1000, 1) })
}

const fixed = (n: number, d: number): string => formatNumber(n, liveLang(), { minimumFractionDigits: d, maximumFractionDigits: d })

export const formatCost = (usd: number): string => tr('chat.turn.cost', { usd: fixed(usd, 2) })

export const stepCount = (n: number): string => tr('chat.turn.steps', { count: n })

export const errorCount = (n: number): string => tr('chat.turn.errors', { count: n })
