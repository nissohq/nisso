import { useEffect, useId, useRef, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { MemoryBackend } from '../../shared/engine'
import type { ImportSource } from '../../shared/importer'
import { decodeError } from '../../shared/i18n/errors'
import { AgentRow } from './AgentRow'
import { agentTick, hasMemories } from './choice'
import { ImportProgress } from './ImportProgress'
import { countHindsight, isActive, openPanel, pickFolder, scan, setKeys, setPicks, startImport, useImport } from './importStore'
import { Tickbox, tickOf } from './Tickbox'
import { useBackend } from './useBackend'
import { useWords } from './useWords'
import { importErrorText, SOURCE_KEYS } from './words'
import './importer.css'

/** What to bring over from which assistant. While an import runs, that run: there is only one at a time.
 * `onStarted`: the bots are made, the rest goes on by itself. `canPick`: the user can point at a folder too.
 * `actionsIn`: where the buttons go, instead of under the choice. */
export function ImportPanel({ onStarted, onSkip, canPick, memory, actionsIn }: { onStarted(): void; onSkip?: () => void; canPick?: boolean; memory?: MemoryBackend; actionsIn?: HTMLElement | null }) {
  const { t, many } = useWords()
  const v = useImport()
  const uid = useId()
  const { isStarting, startNo, run, source, sources, agents } = v
  const isOn = isStarting || isActive(run)
  const isShown = !isOn && !v.ended
  const isReady = isShown && run !== null

  useEffect(() => {
    if (isReady) void openPanel()
  }, [isReady])
  // Also a start that an earlier opening of this screen began; one that is gone by then is told nothing.
  const seenStart = useRef(startNo)
  useEffect(() => {
    if (seenStart.current === startNo) return
    seenStart.current = startNo
    onStarted()
  }, [startNo, onStarted])

  const backend = useBackend(memory)

  if (!isShown) return <ImportProgress isInPanel />

  const skip = onSkip && (
    <button type="button" className="bc-btn" onClick={onSkip}>
      {t('importer.panel.skip')}
    </button>
  )
  const place = (buttons: ReactNode) => (actionsIn ? createPortal(buttons, actionsIn) : <div className="imp-actions">{buttons}</div>)
  if (v.refusal) {
    return (
      <div className="imp">
        <p className="imp-bad" role="alert">
          {importErrorText(v.refusal, t)}{' '}
          {/* Another home is not a thing that passes. */}
          {decodeError(v.refusal)?.code !== 'importer.notHome' && (
            <button type="button" className="imp-link" onClick={() => void openPanel()}>
              {t('importer.panel.again')}
            </button>
          )}
        </p>
        {skip && place(skip)}
      </div>
    )
  }
  const folder = canPick && (
    <button type="button" className="bc-btn is-sm" onClick={() => void pickFolder()}>
      {t('importer.panel.folder')}
    </button>
  )
  const note = (s: ImportSource) =>
    [s.path, v.agentCounts[s.path] !== undefined && t('importer.panel.agents', many(v.agentCounts[s.path])), v.brought.includes(s.path) && t('importer.panel.brought')].filter(Boolean).join(' · ')
  const isNoneOn = !!agents && !agents.some((a) => agentTick(a, v.picks[a.id], source?.kind) !== 'off')
  const hasAnyMemories = !!agents?.some(hasMemories)
  const isKnown = !!source && (v.brought.includes(source.path) || !!agents?.some((a) => a.hasBot))

  return (
    <div className="imp">
      {onSkip && !!sources?.length && <p className="imp-lead">{t('importer.panel.found')}</p>}
      {sources?.length === 0 && <p className="imp-lead">{t(canPick ? 'importer.panel.none' : 'importer.panel.noneHere')}</p>}
      {!!sources?.length && (
        <div className="imp-block">
          <span className="imp-h" id={`${uid}from`}>
            {t('importer.panel.from')}
          </span>
          <div className="imp-sources" role="radiogroup" aria-labelledby={`${uid}from`}>
            {sources.map((s) => (
              <label key={s.path} className={`imp-source${source?.path === s.path ? ' is-on' : ''}`}>
                <input type="radio" name={`${uid}source`} checked={source?.path === s.path} onChange={() => void scan(s)} />
                <span className="imp-agent-text">
                  <b>{t(SOURCE_KEYS[s.kind])}</b>
                  <span className="imp-hint imp-path">{note(s)}</span>
                </span>
              </label>
            ))}
          </div>
          <p className="imp-hint">{t('importer.panel.untouched')}</p>
        </div>
      )}
      {folder && <div>{folder}</div>}
      {v.isScanning && (
        <div className="imp-block" role="status">
          <p className="imp-hint">{t('importer.panel.scanning')}</p>
          <span className="imp-bar is-open" aria-hidden="true">
            <span />
          </span>
        </div>
      )}
      {!!v.error && (
        <p className="imp-bad" role="alert">
          {importErrorText(v.error, t)}{' '}
          {source && !agents && (
            <button type="button" className="imp-link" onClick={() => void scan(source)}>
              {t('importer.panel.again')}
            </button>
          )}
        </p>
      )}
      {agents?.length === 0 && <p className="imp-hint">{t('importer.panel.empty')}</p>}
      {source && !!agents?.length && (
        <>
          <div className="imp-block">
            <div className="imp-line">
              <span className="imp-h" id={`${uid}list`}>
                {t('importer.panel.list')}
              </span>
              <button type="button" className="imp-link imp-end" onClick={() => void scan(source)}>
                {t('importer.panel.rescan')}
              </button>
            </div>
            <ul className="imp-agents" aria-labelledby={`${uid}list`}>
              {agents.map((a) => (
                <AgentRow key={`${source.path}:${a.id}`} a={a} pick={v.picks[a.id]} onPick={(p) => setPicks({ ...v.picks, [a.id]: p })} kind={source.kind} keys={v.keys} isCounting={v.isCounting} />
              ))}
            </ul>
            {isKnown && <p className="imp-hint">{t('importer.panel.onlyNew')}</p>}
            {v.countFailed && (
              <p className="imp-note">
                {t('importer.hindsight.failed')}{' '}
                <button type="button" className="imp-link" onClick={() => void countHindsight()}>
                  {t('importer.panel.again')}
                </button>
              </p>
            )}
          </div>
          <div className="imp-keys">
            <label className="imp-name">
              <Tickbox tick={tickOf(v.keys)} describedBy={`${uid}keys`} onToggle={() => setKeys(!v.keys)} />
              {t('importer.panel.keys')}
            </label>
            <span className="imp-hint imp-under" id={`${uid}keys`}>
              {t('importer.panel.keysHint')}
            </span>
          </div>
          {hasAnyMemories && backend === 'nisso' && agents.some((a) => a.isMemoryTooOld) && <p className="imp-note">{t('importer.panel.memoryTooOld')}</p>}
          {hasAnyMemories && backend === 'hindsight' && <p className="imp-hint">{t('importer.panel.memoryHindsight')}</p>}
          {hasAnyMemories && backend === 'none' && <p className="imp-hint">{t('importer.panel.memoryNone')}</p>}
        </>
      )}
      {isNoneOn && <p className="imp-hint">{t('importer.panel.pickOne')}</p>}
      {(skip || !!agents?.length) &&
        place(
          <>
            {skip}
            {!!agents?.length && (
              <button type="button" className="bc-btn is-primary" disabled={isNoneOn} onClick={() => void startImport()}>
                {t('importer.panel.start')}
              </button>
            )}
          </>
        )}
    </div>
  )
}
