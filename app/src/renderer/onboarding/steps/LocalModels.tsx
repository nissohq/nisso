import { HardDrive } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { LocalModelChoice, LocalServer } from '../../../shared/onboarding'
import { isVpsView } from '../../mobile/platform'
import { useT } from '../../i18n/I18nProvider'
import { formatContext } from '../../manage/formatContext'
import { errorText } from '../../ui/errorText'
import type { Saved } from './ModelChoices'

const NAMES = { ollama: 'Ollama', lmstudio: 'LM Studio' }
/** With the address where it is not the usual one: two servers of the same kind can be listed. */
const nameOf = (s: LocalServer): string =>
  s.kind === 'other' ? s.baseUrl : /^http:\/\/127\.0\.0\.1:(11434|1234)$/.test(s.baseUrl) ? NAMES[s.kind] : `${NAMES[s.kind]} (${new URL(s.baseUrl).host})`

/** The card next to the brands. */
export function LocalButton({ picked, onPick }: { picked: boolean; onPick: () => void }) {
  const { t } = useT()
  return (
    <button type="button" className="bc-tpl ob-provider ob-brand" aria-pressed={picked} aria-label={t('onboarding.model.local')} onClick={onPick}>
      <span className="ob-logo is-named" aria-hidden="true">
        <HardDrive size={20} />
        {t('onboarding.model.local')}
      </span>
      <span className="bc-tpl-m">{t(isVpsView() ? 'onboarding.model.localHintVps' : 'onboarding.model.localHint')}</span>
    </button>
  )
}

/** The models of the servers running on this Mac, or of one at a typed address; the picked one is made ready and used. */
export function LocalModels({ use, onBusy, onSaved, setError }: {
  use: (choice: LocalModelChoice) => Promise<Saved>
  onBusy?: (busy: boolean) => void
  onSaved: (s: Saved) => void
  setError: (e: string | null) => void
}) {
  const { t } = useT()
  /** null: still looking. */
  const [servers, setServers] = useState<LocalServer[] | null>(null)
  const [picked, setPicked] = useState<{ server: LocalServer; model: string; key: string } | null>(null)
  const [busy, setBusy] = useState<'use' | 'connect' | null>(null)
  const [url, setUrl] = useState('')
  const [key, setKey] = useState('')
  /** The typed server's address and the key it was reached with. */
  const typed = useRef<{ baseUrl: string; key: string } | null>(null)
  const live = useRef(true)

  const keyFor = (s: LocalServer): string => (typed.current?.baseUrl === s.baseUrl ? typed.current.key : '')
  const show = (list: LocalServer[]) => {
    setServers(list)
    const locked = list.find((s) => s.locked)
    if (locked) setUrl((u) => u || locked.baseUrl)
    const server = list.find((s) => s.models.some((m) => !m.problem))
    const model = server?.models.find((m) => !m.problem)
    setPicked(server && model ? { server, model: model.id, key: keyFor(server) } : null)
  }
  const look = () => {
    setServers(null)
    setPicked(null)
    setError(null)
    void Promise.resolve()
      .then(() => window.nisso.localServers())
      .then((list) => live.current && show(list))
      .catch((e) => {
        if (!live.current) return
        setServers([])
        setError(errorText(e))
      })
  }

  useEffect(() => {
    live.current = true
    look()
    return () => {
      live.current = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const run = async (kind: 'use' | 'connect', fn: () => Promise<void>) => {
    if (busy) return
    setBusy(kind)
    onBusy?.(true)
    setError(null)
    try {
      await fn()
    } catch (e) {
      if (live.current) setError(errorText(e))
    } finally {
      onBusy?.(false)
      if (live.current) setBusy(null)
    }
  }
  const connect = () =>
    void run('connect', async () => {
      const s = await window.nisso.localProbe(url, key)
      if (!live.current) return
      typed.current = { baseUrl: s.baseUrl, key }
      show([s, ...(servers ?? []).filter((x) => x.baseUrl !== s.baseUrl)])
    })
  const start = () => {
    if (!picked) return
    void run('use', async () => onSaved(await use({ baseUrl: picked.server.baseUrl, key: picked.key, model: picked.model })))
  }

  return (
    <div className="ob-sub ob-local">
      {servers === null ? (
        <p className="ob-wait" role="status">{t(isVpsView() ? 'onboarding.model.localLookingVps' : 'onboarding.model.localLooking')}</p>
      ) : (
        <>
          {servers.length === 0 ? <p className="ob-note">{t(isVpsView() ? 'onboarding.model.localNoneVps' : 'onboarding.model.localNone')}</p> : null}
          {servers.map((s) => (
            <div key={s.baseUrl} className="ob-local-list" role="radiogroup" aria-label={t('onboarding.model.localModels', { name: nameOf(s) })}>
              <span className="ob-sub-h">{t('onboarding.model.localModels', { name: nameOf(s) })}</span>
              {s.models.length === 0 ? <p className="ob-note">{t(s.locked ? 'onboarding.model.localLocked' : 'onboarding.model.localEmpty')}</p> : null}
              {s.models.map((m) => {
                const notes = [
                  m.context ? t('onboarding.model.localContext', { size: formatContext(m.context) }) : '',
                  m.problem === 'context' ? t('onboarding.model.localTooSmall') : m.problem === 'tools' ? t('onboarding.model.localNoTools') : ''
                ].filter(Boolean)
                return (
                  <label key={m.id} className={m.problem ? 'ob-local-model is-off' : 'ob-local-model'}>
                    <input
                      type="radio"
                      name="ob-local-model"
                      disabled={!!m.problem || busy !== null}
                      checked={picked?.server.baseUrl === s.baseUrl && picked.model === m.id}
                      onChange={() => setPicked({ server: s, model: m.id, key: keyFor(s) })}
                    />
                    <span>{m.id}</span>
                    {notes.length ? <span className="ob-meta">{notes.join(' · ')}</span> : null}
                  </label>
                )
              })}
            </div>
          ))}
          {servers.length > 0 ? <p className="bc-hint">{t('onboarding.model.localSizeNote')}</p> : null}
          {picked?.server.kind === 'ollama' ? <p className="bc-hint">{t('onboarding.model.localOllamaNote')}</p> : null}
          <div className="ob-row">
            {picked ? (
              <button type="button" className="bc-btn is-primary is-sm" onClick={start} disabled={busy !== null}>
                {t('onboarding.model.localUse')}
              </button>
            ) : null}
            <button type="button" className="bc-btn is-sm" onClick={look} disabled={busy !== null}>
              {t('onboarding.model.localAgain')}
            </button>
          </div>
          {busy === 'use' ? <p className="ob-wait" role="status">{t('onboarding.model.localPreparing')}</p> : null}
          <details open={servers.some((s) => s.locked) || undefined}>
            <summary className="ob-sub-h">{t('onboarding.model.localOther')}</summary>
            <div className="bc-field ob-field">
              <label className="bc-label" htmlFor="ob-local-url">{t('onboarding.model.localUrl')}</label>
              <input id="ob-local-url" className="bc-input is-mono" spellCheck={false} autoComplete="off" placeholder="http://127.0.0.1:8000" value={url} onChange={(e) => setUrl(e.target.value)} />
              <label className="bc-label" htmlFor="ob-local-key">{t('onboarding.model.localKeyLabel')}</label>
              <input id="ob-local-key" className="bc-input is-mono" type="password" autoComplete="off" value={key} onChange={(e) => setKey(e.target.value)} />
              <div className="ob-row">
                <button type="button" className="bc-btn is-sm" onClick={connect} disabled={busy !== null || !url.trim()}>
                  {t('onboarding.model.localConnect')}
                </button>
              </div>
            </div>
          </details>
        </>
      )}
    </div>
  )
}
