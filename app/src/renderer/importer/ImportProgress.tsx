import { useEffect, useRef, useState } from 'react'
import type { ImportState } from '../../shared/importer'
import { ConfirmRow } from '../manage/ConfirmRow'
import { DOING_KEYS, SOURCE_KEYS, waitingText, type T } from './words'
import { hideEnded, isActive, loadSources, nextSource, openImport, scan, stopImport, useImport, type ImportView } from './importStore'
import { useWords } from './useWords'
import './importer.css'

function doing(run: ImportState | null, t: T): string {
  if (!run?.phase) return t('importer.progress.preparing')
  const what = t(DOING_KEYS[run.phase])
  const name = run.agent && run.result?.agents.find((a) => a.id === run.agent)?.name
  return name ? t('importer.progress.ofAgent', { what, name }) : what
}

const endedKey = (ended: 'done' | 'cancelled'): string => (ended === 'done' ? 'importer.progress.done' : 'importer.progress.stopped')

function Stop({ v }: { v: ImportView }) {
  const { t } = useWords()
  const [isAsking, setIsAsking] = useState(false)
  const [wasAsked, setWasAsked] = useState(false)
  const stop = useRef<HTMLButtonElement>(null)
  const ask = useRef<HTMLDivElement>(null)
  // The button and the question take each other's place, so the focus has to go along. First on the safe answer.
  useEffect(() => {
    if (isAsking) ask.current?.querySelector<HTMLElement>('.btn-ghost')?.focus()
    else if (wasAsked) stop.current?.focus()
  }, [isAsking, wasAsked])
  if (v.isStopping) return <p className="imp-hint">{t('importer.progress.stopping')}</p>
  return (
    <>
      {v.stopFailed && (
        <p className="imp-bad" role="alert">
          {t('importer.progress.stopFailed')}
        </p>
      )}
      {isAsking ? (
        <div ref={ask}>
          <ConfirmRow
            text={t('importer.progress.stopAsk')}
            onYes={() => {
              setIsAsking(false)
              void stopImport()
            }}
            onNo={() => setIsAsking(false)}
          />
        </div>
      ) : (
        <button
          ref={stop}
          type="button"
          className="bc-btn is-sm"
          onClick={() => {
            setIsAsking(true)
            setWasAsked(true)
          }}
        >
          {t('importer.progress.stop')}
        </button>
      )}
    </>
  )
}

/** Offers the other source, or the choice as a whole. */
function Another({ v, onClick }: { v: ImportView; onClick: () => void }) {
  const { t } = useWords()
  const next = nextSource(v)
  return (
    <button type="button" className="bc-btn is-sm" onClick={onClick}>
      {next ? t('importer.progress.other', { name: t(SOURCE_KEYS[next.kind]) }) : t('importer.progress.another')}
    </button>
  )
}

/** The run that goes on, waits, or has just ended. Nothing without one.
 * `isLine`: the short form above a page. `isQuiet`: something else on the screen already announces the run. `isInPanel`:
 * the choice of the next import comes in its place, so no dialog has to open for it. */
export function ImportProgress({ isLine, isQuiet, isInPanel, hasResultLink = true }: { isLine?: boolean; isQuiet?: boolean; isInPanel?: boolean; hasResultLink?: boolean }) {
  const { t, num } = useWords()
  const v = useImport()
  const { run, isStarting } = v
  const isOn = isStarting || isActive(run)
  const ended = isOn ? null : v.ended
  const hasSources = v.sources !== null
  useEffect(() => {
    if (ended && !hasSources) void loadSources()
  }, [ended, hasSources])
  if (!isOn && !ended) return null

  const isWaiting = run?.status === 'waiting'
  const now = isActive(run) ? run : null
  const text = ended ? t(endedKey(ended)) : isWaiting ? t('importer.progress.waiting') : doing(now, t)
  const why = isWaiting ? waitingText(run.waitingFor, t) : null
  // One agent of one says nothing.
  const hasCount = !!now && !isWaiting && now.total > 1
  const percent = now && now.total > 0 ? Math.min(100, Math.round((now.done / now.total) * 100)) : null

  return (
    <div className={`imp-run${isLine ? ' is-line' : ''}${isWaiting ? ' is-waiting' : ''}`}>
      <div className="imp-run-head">
        {/* Without the count: it would be read out several times a second. */}
        <span className="imp-run-text" role={isQuiet ? undefined : 'status'}>
          <b>{text}</b>
          {why && <span className="imp-hint">{why}</span>}
        </span>
        {hasCount && <span className="imp-count">{t('importer.progress.count', { done: num(now.done), total: num(now.total) })}</span>}
      </div>
      {isOn && !isWaiting && (
        <span className={`imp-bar${percent === null ? ' is-open' : ''}`} role="progressbar" aria-label={t('importer.progress.label')} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent ?? undefined}>
          <span style={percent === null ? undefined : { width: `${percent}%` }} />
        </span>
      )}
      {!isLine && now && !isWaiting && <p className="imp-hint">{t('importer.progress.background')}</p>}
      <div className="imp-run-actions">
        {isOn && <Stop v={v} />}
        {(ended || isLine) && hasResultLink && run?.result && (
          <button type="button" className="bc-btn is-sm" onClick={() => openImport('result')}>
            {ended ? t('importer.progress.result') : t('importer.progress.show')}
          </button>
        )}
        {ended && (
          <Another
            v={v}
            onClick={() => {
              const next = nextSource(v)
              hideEnded()
              if (!isInPanel) openImport('panel')
              if (next) void scan(next)
            }}
          />
        )}
        {ended && isLine && (
          <button type="button" className="bc-btn is-sm is-link" onClick={hideEnded}>
            {t('importer.progress.dismiss')}
          </button>
        )}
      </div>
    </div>
  )
}

/** The line above every page of the app. */
export function ImportBanner() {
  const v = useImport()
  if (!v.isStarting && !isActive(v.run) && !v.ended) return null
  return (
    <div className="conn-banner-wrap">
      <div className="conn-banner imp-banner">
        <ImportProgress isLine />
      </div>
    </div>
  )
}
