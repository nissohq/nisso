import { useEffect, useState } from 'react'
import type { MemViewInfo } from '../../shared/memory-view'
import { MemoryView } from './memory/MemoryView'
import { MemoryTab } from './MemoryTab'
import { useT } from '../i18n/I18nProvider'
import { Group, Row, Seg } from '../settings/ui'

/** `backend`: the active memory store's view (Nisso memory or Hindsight). */
type Source = 'notes' | 'backend'
const KEY = 'nisso.memorySource'

function readSource(): Source {
  try {
    const v = localStorage.getItem(KEY)
    // 'hindsight' is the pre-Nisso-memory value of the same choice.
    return v === 'backend' || v === 'hindsight' ? 'backend' : 'notes'
  } catch {
    return 'notes'
  }
}

/** The active backend's view info; null until known (and when it cannot be read: the backend option stays hidden). */
function useMemInfo(): MemViewInfo | null {
  const [info, setInfo] = useState<MemViewInfo | null>(null)
  useEffect(() => {
    let live = true
    Promise.resolve()
      .then(() => window.nisso.memInfo())
      .then((i) => live && i && setInfo(i))
      .catch(() => live && setInfo({ kind: null, types: [], dailyLog: false }))
    return () => {
      live = false
    }
  }, [])
  return info
}

/** Memory: the built-in engine memory (MEMORY.md / USER.md, editable) or the active memory store (read-only): Nisso
 * memory or the Hindsight server. With no memory backend only the engine memory is offered. */
export function MemorySourceTab({ cards = false }: { cards?: boolean } = {}) {
  const { t } = useT()
  const info = useMemInfo()
  const [chosen, setSourceState] = useState<Source>(readSource)
  const hasBackend = !!info?.kind
  const source: Source = hasBackend ? chosen : 'notes'
  const backendLabel = info?.kind === 'nisso' ? t('manage.memory.nisso') : t('manage.memory.hindsight')
  const setSource = (s: Source) => {
    setSourceState(s)
    try {
      localStorage.setItem(KEY, s)
    } catch {
      /* not remembered */
    }
  }
  const options: { value: Source; label: string }[] = [{ value: 'notes', label: t('manage.memory.notes') }, ...(hasBackend ? [{ value: 'backend' as const, label: backendLabel }] : [])]
  const view = info && hasBackend ? <MemoryView info={info} /> : null
  if (cards)
    return (
      <>
        <Group title={t('manage.memory.source')}>
          <Row label={t('manage.memory.sourceLabel')} desc={t(info?.kind === 'nisso' ? 'manage.memory.sourceDescNisso' : 'manage.memory.sourceDesc')}>
            <Seg label={t('manage.memory.sourceLabel')} value={source} onChange={setSource} options={options} />
          </Row>
        </Group>
        {source === 'notes' ? <MemoryTab cards /> : <div className="st-hindsight">{view}</div>}
      </>
    )
  return (
    <div className="mem-source">
      <div className="mem-source-bar" role="radiogroup" aria-label={t('manage.memory.sourceLabel')}>
        {options.map((o) => (
          <button key={o.value} type="button" role="radio" aria-checked={source === o.value} className="mem-source-opt" onClick={() => setSource(o.value)}>
            {o.label}
          </button>
        ))}
      </div>
      <div className="mem-source-body">{source === 'notes' ? <MemoryTab /> : view}</div>
    </div>
  )
}
