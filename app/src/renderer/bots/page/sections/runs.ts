import type { SessionListItem } from '../../../../shared/chat'
import { liveLang, translateLive as tr } from '../../../../shared/i18n/errors'
import { clockOf } from '../../../cron/dateLabels'

const SOURCE_KEYS: Record<string, string> = { cron: 'bots.runs.source.cron', cron_output: 'bots.runs.source.cron', kanban: 'bots.runs.source.kanban', subagent: 'bots.runs.source.subagent', oneshot: 'bots.runs.source.oneshot' }
const FAILED = /error|fail|crash|timeout|exception|abort/i

/** "3m 40s", "1h 39m", "45s" (BotDetail mockup). */
export function durationLabel(sec: number): string {
  const s = Math.max(0, Math.round(sec))
  if (s < 60) return tr('bots.runs.dur.s', { s })
  if (s < 3600) {
    const m = Math.floor(s / 60)
    const r = s % 60
    return r ? tr('bots.runs.dur.ms', { m, s: r }) : tr('bots.runs.dur.m', { m })
  }
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  return m ? tr('bots.runs.dur.hm', { h, m }) : tr('bots.runs.dur.h', { h })
}

const hhmm = (ts: number): string => clockOf(ts * 1000, liveLang())

/** ✓ ended, ✗ ended with an error-like reason, ● still running; null when the row carries no run info. */
export function runMark(s: SessionListItem): { glyph: string; tone: 'ok' | 'bad' | 'live'; label: string } | null {
  if (s.endedAt === undefined) return null
  if (s.endedAt === null) return { glyph: '●', tone: 'live', label: tr('bots.runs.mark.live') }
  if (s.endReason && FAILED.test(s.endReason)) return { glyph: '✗', tone: 'bad', label: tr('bots.runs.mark.bad') }
  return { glyph: '✓', tone: 'ok', label: tr('bots.runs.mark.ok') }
}

/** "Scheduled · 7:00 · 3m 40s" (source, start, duration; "running" while running). */
export function runPreview(s: SessionListItem): string {
  const parts: string[] = []
  parts.push(s.source && Object.hasOwn(SOURCE_KEYS, s.source) ? tr(SOURCE_KEYS[s.source]) : tr('bots.runs.source.other'))
  if (s.startedAt) parts.push(hhmm(s.startedAt))
  if (s.startedAt && s.endedAt) parts.push(durationLabel(s.endedAt - s.startedAt))
  else if (s.startedAt && s.endedAt === null) parts.push(tr('bots.runs.running'))
  if (s.endReason && FAILED.test(s.endReason)) parts.push(s.endReason)
  return parts.join(' · ')
}
