import type { TFunction } from 'i18next'
import type { PublishedAppView } from '../../shared/apps'
import type { Lang } from '../../shared/i18n'
import { formatDate, formatTime } from '../../shared/i18n/format'
import type { ArtifactKind } from '../artifacts/extract'

/** The message the "ask the bot to change it" chat starts with (in the composer, not sent). */
export const changeDraft = (a: Pick<PublishedAppView, 'title' | 'slug'>, t: TFunction): string =>
  t('apps.changeDraft', { title: a.title, slug: a.slug })

/** Date and time for a version row (several versions can land on the same day). */
export const dateTimeOf = (sec: number, lang: Lang): string => {
  const d = new Date(sec * 1000)
  return `${formatDate(d, lang, 'shortYear')} ${formatTime(d, lang)}`
}

/** The placeholder thumbnail letter: the first letter of the title. */
export const initialOf = (title: string): string => title.trim().charAt(0).toUpperCase() || '?'

const sameDay = (a: Date, b: Date): boolean => a.toDateString() === b.toDateString()

/** Day-only label (versions): `today`, `yesterday`, `Dec 6`. */
export function dayLabel(sec: number, t: TFunction, lang: Lang, nowMs: number = Date.now()): string {
  const d = new Date(sec * 1000)
  if (sameDay(d, new Date(nowMs))) return t('apps.when.todayShort')
  return whenLabel(sec, t, lang, nowMs)
}

/** The short time label of cards and rows: `today 11:20 AM`, `yesterday`, `Dec 6`, with the year for older years. */
export function whenLabel(sec: number | undefined, t: TFunction, lang: Lang, nowMs: number = Date.now()): string {
  if (sec === undefined) return ''
  const d = new Date(sec * 1000)
  const now = new Date(nowMs)
  if (sameDay(d, now)) return t('apps.when.today', { time: formatTime(d, lang, 'numeric') })
  if (sameDay(d, new Date(nowMs - 86_400_000))) return t('apps.when.yesterday')
  return formatDate(d, lang, d.getFullYear() === now.getFullYear() ? 'shortMonth' : 'shortYear')
}

export type ItemKind = 'app' | ArtifactKind

/** Plural kind labels (section headings, filter chips). */
export const KIND_LABEL_KEY: Record<ItemKind, string> = {
  app: 'apps.kind.app',
  html: 'artifacts.kind.html',
  image: 'artifacts.kind.image',
  file: 'artifacts.kind.file',
  url: 'artifacts.kind.url',
  code: 'artifacts.kind.code'
}
/** The kinds an artifact filter offers, in display order. */
export const ARTIFACT_KINDS: ArtifactKind[] = ['html', 'image', 'file', 'url', 'code']
/** The singular label of the preview panel's header. */
export const KIND_ONE_KEY: Record<ItemKind, string> = {
  app: 'apps.kind.app',
  html: 'apps.kind.html',
  image: 'apps.kind.image',
  file: 'apps.kind.file',
  url: 'apps.kind.url',
  code: 'apps.kind.code'
}
