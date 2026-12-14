import { formatRelative, type RelativeT } from '../../shared/i18n/format'
import { liveLang, translateLive } from '../../shared/i18n/errors'
import type { Lang } from '../../shared/i18n'

/** Compact relative time ("just now", "3 min ago"). `ts` is unix seconds, `nowMs` epoch millis; language and translator default to the live UI ones. */
export function relativeTime(ts: number, nowMs: number = Date.now(), lang: Lang = liveLang(), t: RelativeT = translateLive): string {
  return formatRelative(new Date(ts * 1000), new Date(nowMs), lang, t)
}
