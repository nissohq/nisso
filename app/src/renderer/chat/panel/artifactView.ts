import { artifactTitle, type Artifact, type ArtifactKind } from '../../artifacts/extract'
import { classifyLink } from '../../artifacts/links'
import { liveLang, translateLive as tr } from '../../../shared/i18n/errors'
import { clockOf, shortDate } from '../../cron/dateLabels'

export const KIND_LABEL_KEYS: Record<ArtifactKind, string> = { html: 'artifacts.kind.html', image: 'artifacts.kind.image', file: 'artifacts.kind.file', url: 'artifacts.kind.url', code: 'artifacts.kind.code' }
export const KIND_GLYPH: Record<ArtifactKind, string> = { html: '‹›', image: '▧', file: '▤', url: '↗', code: '{}' }

/** HTML and images get a small preview card in the grid; everything else is a row. */
export const isVisual = (a: Artifact): boolean => a.kind === 'html' || a.kind === 'image'

/** A public page opens in the browser (it rarely allows framing), not in the pane. */
export function isExternal(a: Artifact): boolean {
  if (a.kind !== 'url' || !a.url) return false
  return classifyLink(a.url)?.kind === 'external'
}

/** "today 10:06 AM" / "yesterday" / "Dec 7" */
export function stamp(ms: number | undefined, now: Date = new Date()): string {
  if (!ms) return ''
  const d = new Date(ms)
  if (d.toDateString() === now.toDateString()) return tr('bots.day.today', { time: clockOf(ms, liveLang()) })
  const y = new Date(now)
  y.setDate(y.getDate() - 1)
  return d.toDateString() === y.toDateString() ? tr('common.time.yesterday') : shortDate(ms, liveLang())
}

/** Where it lives: the path (home as ~), the address, or the code block's language and length. */
export function whereOf(a: Artifact): { label: string; value: string } {
  if (a.kind === 'code' || a.kind === 'html') return { label: tr('apps.panel.language'), value: a.title }
  if (a.kind === 'url') return { label: tr('apps.panel.address'), value: a.url ?? a.title }
  return { label: tr('apps.panel.place'), value: (a.path ?? a.title).replace(/^\/Users\/[^/]+/, '~') }
}

/** "Files · Basil · today 10:29" */
export function subOf(a: Artifact, bot: string, ms?: number): string {
  return [tr(KIND_LABEL_KEYS[a.kind]), bot, stamp(ms)].filter(Boolean).join(' · ')
}

/** Same name as on Published apps (see artifactTitle). */
export const displayTitle = artifactTitle
