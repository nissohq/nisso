import { useEffect, useState } from 'react'
import type { Lang } from '../../shared/i18n'
import { formatRelative } from '../../shared/i18n/format'
import { notesFor, type UpdateState } from '../../shared/updates'
import { useUpdateState } from '../hooks/useUpdateState'
import { useT } from '../i18n/I18nProvider'
import { errorText } from '../ui/errorText'
import { Btn, Group, Note, Row, Switch } from './ui'

/** The Hungarian article (a / az) and "in" suffix (-ban / -ben) of a version number, as it is read aloud. Only the hu strings use it. */
export function huVersionWords(version: string): { article: string; suffix: string } {
  const parts = version.split('.')
  const first = parts[0] ?? ''
  // 1, 5 (and 50…) are read with a vowel first; 10–19 are not.
  const article = first === '1' || first.startsWith('5') ? 'az' : 'a'
  const n = Number(parts[parts.length - 1])
  const ONES = ['ban', 'ben', 'ben', 'ban', 'ben', 'ben', 'ban', 'ben', 'ban', 'ben'] // the vowel harmony of the words for 0 to 9
  const TENS = ['', 'ben', 'ban', 'ban', 'ben', 'ben', 'ban', 'ben', 'ban', 'ben'] // the same for 10, 20 … 90
  let suffix = 'ban'
  if (Number.isInteger(n) && n >= 0) {
    if (n % 10 !== 0 || n === 0) suffix = ONES[n % 10]
    else if (Math.floor(n / 10) % 10 !== 0) suffix = TENS[Math.floor(n / 10) % 10]
    else suffix = n % 1000 === 0 ? 'ben' : 'ban' // thousand / hundred
  }
  return { article, suffix }
}

function useNow(ms = 30_000): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), ms)
    return () => clearInterval(id)
  }, [ms])
  return now
}

/** Settings › Updates: the running version and its status, the automatic-download switch, what changed. */
export function UpdatesSection() {
  const { t, i18n } = useT()
  const lang = i18n.language as Lang
  const [state, setState] = useUpdateState()
  const [busy, setBusy] = useState(false)
  const [autoFailed, setAutoFailed] = useState(false)
  const [asking, setAsking] = useState(false)
  const now = useNow()
  if (!state) return null
  const version = state.version ?? ''

  const call = (fn: () => Promise<UpdateState> | Promise<unknown>) => {
    setBusy(true)
    Promise.resolve()
      .then(fn)
      .then((s) => {
        if (s && typeof s === 'object' && 'phase' in s) setState(s as UpdateState)
      })
      .catch(() => {})
      .finally(() => setBusy(false))
  }

  const engineOnly = state.engineReady && (state.phase === 'idle' || state.phase === 'error' || state.phase === 'checking')

  const status = (): string => {
    if (!state.enabled) return t('updates.settings.status.disabled')
    if (engineOnly) return t('updates.settings.status.engineReady')
    switch (state.phase) {
      case 'ready':
        return t(state.engineLater ? 'updates.settings.status.readyEngineLater' : 'updates.settings.status.ready', { version })
      case 'checking':
        return t('updates.settings.status.checking')
      case 'downloading':
        return t(state.part === 'engine' ? 'updates.settings.status.downloadingEngine' : 'updates.settings.status.downloading', { version, percent: state.percent ?? 0 })
      case 'available':
        return t('updates.settings.status.available', { version })
      case 'error':
        return t('updates.settings.status.error')
      case 'idle':
        return state.checkedAt ? t('updates.settings.status.idle', { time: formatRelative(new Date(state.checkedAt), new Date(now), lang, t) }) : t('updates.settings.status.never')
    }
  }

  const restart = (force: boolean) => {
    setBusy(true)
    Promise.resolve()
      .then(() => window.nisso.updateRestart(force))
      .then((r) => setAsking(r === 'confirm'))
      .catch(() => setAsking(false))
      .finally(() => setBusy(false))
  }

  const action =
    state.phase === 'ready' || engineOnly ? (
      <Btn disabled={busy || state.installing} onClick={() => restart(false)}>
        {state.installing ? t('updates.banner.installing') : t(engineOnly ? 'updates.banner.restart' : 'updates.settings.restart')}
      </Btn>
    ) : state.phase === 'available' ? (
      <Btn disabled={busy} onClick={() => call(() => window.nisso.updateDownload())}>
        {t('updates.settings.download')}
      </Btn>
    ) : (
      <Btn disabled={busy || !state.enabled || state.phase === 'checking' || state.phase === 'downloading'} onClick={() => call(() => window.nisso.updateCheck())}>
        {t('updates.settings.check')}
      </Btn>
    )

  const toggleAuto = () => {
    const next = !state.autoDownload
    setAutoFailed(false)
    setState({ ...state, autoDownload: next })
    Promise.resolve()
      .then(() => window.nisso.updateSetAutoDownload(next))
      .then((s) => s && setState(s))
      .catch(() => {
        setState({ ...state, autoDownload: !next })
        setAutoFailed(true)
      })
  }

  const notes = notesFor(state.notes, lang)
  const words = huVersionWords(version)

  return (
    <>
      <Group title={t('updates.settings.currentTitle')}>
        <Row label={t('updates.settings.current', { current: state.current })} desc={<span role="status">{status()}</span>}>
          {action}
        </Row>
        {state.manual && <Note>{t('updates.banner.manual')}</Note>}
        {state.phase === 'ready' && state.error && (
          <Note tone="bad" role="alert">
            {errorText(state.error)}
          </Note>
        )}
        {asking && !state.installing && (
          <div className="st-row" role="alertdialog" aria-label={t('updates.busy.title')}>
            <span className="st-row-text">
              <span className="st-row-label">{t('updates.busy.title')}</span>
              <span className="st-row-desc">{t('updates.busy.body')}</span>
            </span>
            <Btn onClick={() => setAsking(false)}>{t('updates.busy.cancel')}</Btn>
            <Btn disabled={busy} onClick={() => restart(true)}>
              {t('updates.busy.confirm')}
            </Btn>
          </div>
        )}
      </Group>
      <Group title={t('updates.settings.autoTitle')}>
        <Row label={t('updates.settings.auto')} desc={t('updates.settings.autoDesc')}>
          <Switch checked={state.autoDownload} label={t('updates.settings.auto')} onChange={toggleAuto} />
        </Row>
        {autoFailed && (
          <Note tone="bad" role="alert">
            {t('updates.settings.autoFailed')}
          </Note>
        )}
      </Group>
      {version && notes.length > 0 && (
        <Group title={t('updates.settings.notesTitle', { version, article: words.article, suffix: words.suffix })}>
          <ul className="st-notes">
            {notes.map((n, i) => (
              <li key={i}>{n}</li>
            ))}
          </ul>
        </Group>
      )}
    </>
  )
}
