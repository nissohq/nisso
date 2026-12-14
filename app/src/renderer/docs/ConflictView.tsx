// Side-by-side block comparison of the user's unsaved text and the version on disk; pick per block, save the merge.
import { useMemo, useState } from 'react'
import { USER_AUTHOR } from '../../shared/docs'
import type { Lang } from '../../shared/i18n'
import { formatTime } from '../../shared/i18n/format'
import { useT } from '../i18n/I18nProvider'
import { diffUnits, mergeRows, splitFrontMatter, units, type DiffRow } from '../../shared/markdown'
import { authorLabel } from './format'
import { AuthorDot } from './parts'

export interface Conflict {
  /** The user's unsaved full text. */
  mine: string
  mineAt: number
  /** The text on disk. */
  text: string
  hash: string
  author?: string
  at: number
}

/** The Hungarian possessive of a name ("Mira's"): a final a/e is lengthened before the suffix. Other languages do not use it. */
export function possessive(name: string): string {
  const last = name.slice(-1)
  if (last === 'a') return `${name.slice(0, -1)}áé` // i18n-ignore: Hungarian possessive suffix rule; only the hu string uses it
  if (last === 'e') return `${name.slice(0, -1)}éé` // i18n-ignore: Hungarian possessive suffix rule; only the hu string uses it
  return `${name}é` // i18n-ignore: Hungarian possessive suffix rule; only the hu string uses it
}

/** Display only: a list block reads as plain lines (no "- " marker, no ** or `), like the design; "## ", tables and images stay. */
export function plain(md: string): string {
  return md
    .split('\n')
    .map((l) =>
      l
        .replace(/^(\s*)(?:[-*+]|\d+\.)\s+(?:\[[ xX]\]\s+)?/, '$1')
        .replace(/(\*\*|__)(.+?)\1/g, '$2')
        .replace(/(?<![*\w])\*(?!\s)(.+?)(?<!\s)\*(?![*\w])/g, '$1')
        .replace(/`([^`]+)`/g, '$1')
        .replace(/(?<!!)\[([^\]]+)\]\([^)]*\)/g, '$1')
    )
    .join('\n')
}

export function ConflictView({ conflict, names, onCancel, onSave }: { conflict: Conflict; names: (n: string) => string; onCancel(): void; onSave(text: string): void }) {
  const { t, i18n } = useT()
  const clock = (ms: number) => formatTime(new Date(ms), i18n.language as Lang)
  const mine = splitFrontMatter(conflict.mine)
  const theirs = splitFrontMatter(conflict.text)
  const rows: DiffRow[] = useMemo(() => diffUnits(units(mine.body), units(theirs.body)), [mine.body, theirs.body])
  const [pick, setPick] = useState<Record<number, 'a' | 'b'>>({})
  const side = (i: number): 'a' | 'b' => pick[i] ?? 'a'
  const author = conflict.author ?? '?'
  const theirName = author === '?' ? t('docs.conflict.diskName') : authorLabel(author, names, t)
  const diffs = rows.map((r, i) => (r.kind === 'diff' ? i : -1)).filter((i) => i >= 0)
  const mineN = diffs.filter((i) => side(i) === 'a').length
  const theirN = diffs.length - mineN
  const theirVersion = author === '?' ? t('docs.conflict.diskVersion') : t('docs.conflict.theirVersion', { name: theirName })

  const cell = (r: DiffRow & { kind: 'diff' }, i: number, s: 'a' | 'b') => {
    const u = s === 'a' ? r.a : r.b
    const on = side(i) === s
    return (
      <button type="button" className={`dc-cf-cell${on ? ' is-picked' : ''}`} aria-pressed={on} onClick={() => setPick((p) => ({ ...p, [i]: s }))}>
        <span className={`dc-cf-text${u ? '' : ' is-none'}`}>{u ? plain(u.text) : s === 'a' ? t('docs.conflict.missingMine') : author === '?' ? t('docs.conflict.missingDisk') : t('docs.conflict.missingTheirs', { name: theirName })}</span>
        <span className="dc-cf-pick">{on ? t('docs.conflict.kept') : t('docs.conflict.keep')}</span>
      </button>
    )
  }

  return (
    <div className="dc-cf" aria-label={t('docs.conflict.label')}>
      <div className="dc-cf-heads">
        <span>
          <AuthorDot author={USER_AUTHOR} label={t('docs.author.you')} size={16} />
          <b>{t('docs.conflict.yours')}</b> · {t('docs.conflict.unsavedAt', { time: clock(conflict.mineAt) })}
        </span>
        <span>
          <AuthorDot author={author} label={theirName} size={16} />
          <b>{theirVersion}</b> · {t('docs.conflict.onDiskAt', { time: clock(conflict.at) })}
        </span>
      </div>
      <div className="dc-cf-rows">
        {rows.map((r, i) =>
          r.kind === 'same' ? (
            // Only the unchanged blocks next to a change are shown, as context.
            r.a.text.trim() && (rows[i - 1]?.kind === 'diff' || rows[i + 1]?.kind === 'diff') ? (
              <div key={i} className="dc-cf-same">
                {plain(r.a.text)}
                <span> · {t('docs.conflict.same')}</span>
              </div>
            ) : null
          ) : (
            <div key={i} className="dc-cf-pair">
              {cell(r, i, 'a')}
              {cell(r, i, 'b')}
            </div>
          )
        )}
      </div>
      <div className="dc-cf-foot">
        <span>
          {t('docs.conflict.foot', { mine: mineN, theirs: theirN, owner: author === '?' ? t('docs.conflict.ownerDisk') : t('docs.conflict.ownerNamed', { name: theirName, possessive: possessive(theirName) }), stash: t('docs.stashLabel'), version: theirVersion })}
        </span>
        <span className="dc-flex" />
        <button type="button" className="dc-btn dc-btn-ghost" onClick={onCancel}>
          {t('common.cancel')}
        </button>
        <button type="button" className="dc-btn dc-btn-primary" onClick={() => onSave(mine.raw + mergeRows(rows, side))}>
          {t('docs.conflict.saveMerged')}
        </button>
      </div>
    </div>
  )
}
