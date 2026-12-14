import { translateLive } from './i18n/errors'
import { APP_NAMES } from './coexist'

/** Fence language the bot uses to signal a missing key / access / 2FA code inside a block reason. */
export const SIGNAL_FENCE = APP_NAMES.signalFence

export type Signal =
  | { type: 'vault-key'; origin: string; reason: string }
  | { type: 'access'; target: string; reason: string }
  | { type: '2fa'; origin: string }
  | { type: 'ask'; askId: string }

const FENCE = SIGNAL_FENCE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const BLOCK = new RegExp('```' + FENCE + '[ \\t]*\\r?\\n([\\s\\S]*?)\\r?\\n?```')

const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v.trim() !== ''

/** Legacy keys/values (tipus / miert / mihez, vault-kulcs / hozzaferes) map onto the new ones. */
const LEGACY_TYPE: Record<string, string> = { 'vault-kulcs': 'vault-key', hozzaferes: 'access' }

/** Normalises a signal object of either shape (new, or package-12 tipus/miert/mihez) to a Signal; null when unmappable. */
export function normalizeSignal(v: unknown): Signal | null {
  if (!v || typeof v !== 'object') return null
  const j = v as Record<string, unknown>
  const raw = j.type ?? j.tipus
  const type = typeof raw === 'string' ? LEGACY_TYPE[raw] ?? raw : raw
  const reason = j.reason ?? j.miert
  const target = j.target ?? j.mihez
  switch (type) {
    case 'vault-key':
      return nonEmpty(j.origin) && nonEmpty(reason) ? { type: 'vault-key', origin: j.origin, reason } : null
    case 'access':
      return nonEmpty(target) && nonEmpty(reason) ? { type: 'access', target, reason } : null
    case '2fa':
      return nonEmpty(j.origin) ? { type: '2fa', origin: j.origin } : null
    case 'ask': {
      const id = j.ask_id ?? j.askId
      return nonEmpty(id) ? { type: 'ask', askId: id } : null
    }
    default:
      return null
  }
}

export function parseSignal(text: string | undefined): Signal | null {
  const m = text ? BLOCK.exec(text) : null
  if (!m) return null
  try {
    return normalizeSignal(JSON.parse(m[1]))
  } catch {
    return null
  }
}

/** The text without the signal block (for display). */
export function stripSignal(text: string): string {
  return text.replace(BLOCK, '').trim()
}

/** One readable line for the detail view. */
export function signalLine(s: Signal): string {
  switch (s.type) {
    case 'vault-key': return translateLive('inbox.signal.vaultKey', { origin: s.origin, reason: s.reason })
    case 'access': return translateLive('inbox.signal.access', { target: s.target, reason: s.reason })
    case '2fa': return translateLive('inbox.signal.twoFa', { origin: s.origin })
    case 'ask': return translateLive('inbox.signal.ask', { askId: s.askId })
  }
}
