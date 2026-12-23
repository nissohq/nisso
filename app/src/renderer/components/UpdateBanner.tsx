// 29: the update line on top of the main area. Downloading: the version, the percent and a thin progress bar.
// Ready: "New version ready (x)." with "What's new?" (the notes open in the banner), "Later" (hidden until the next start or
// a newer version) and "Restart now". Available (automatic download off): "Download". Checking, idle and a failed
// (offline) check show nothing; the next tick retries.
import { Download, RefreshCw } from 'lucide-react'
import { useId, useState, useSyncExternalStore } from 'react'
import type { Lang } from '../../shared/i18n'
import { notesFor } from '../../shared/updates'
import { useT } from '../i18n/I18nProvider'
import { useUpdateState } from '../hooks/useUpdateState'
import { errorText } from '../ui/errorText'
import './update.css'

// "Later": the version the banner was hidden for, until the app starts again (module state, not stored).
/** What "Later" hides when only the engine is new. */
const ENGINE_KEY = 'engine'
let dismissed: string | null = null
const listeners = new Set<() => void>()
const subscribe = (l: () => void) => (listeners.add(l), () => void listeners.delete(l))
function setDismissed(version: string | null): void {
  dismissed = version
  for (const l of listeners) l()
}
const dismiss = (version: string | null): void => setDismissed(version ?? '')
/** Test hook: the banner shows again. */
export const resetUpdateBannerDismissal = (): void => setDismissed(null)

export function UpdateBanner() {
  const { t, i18n } = useT()
  const notesId = useId()
  const [open, setOpen] = useState(false)
  const [state, setState] = useUpdateState()
  const hidden = useSyncExternalStore(subscribe, () => dismissed)
  const [asking, setAsking] = useState(false)
  const [busy, setBusy] = useState(false)

  if (!state) return null
  const version = state.version ?? ''

  if (state.phase === 'downloading') {
    const percent = state.percent ?? 0
    const text = t(state.part === 'engine' ? 'updates.banner.downloadingEngine' : 'updates.banner.downloading', { version, percent })
    return (
      <div className="conn-banner-wrap">
        <div className="conn-banner update-banner" role="status">
          <Download className="update-ico" size={16} strokeWidth={1.8} aria-hidden="true" />
          <span className="update-text">{text}</span>
          <span className="update-bar" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent} aria-label={text}>
            <span style={{ width: `${percent}%` }} />
          </span>
        </div>
      </div>
    )
  }

  // This app's new engine arrived after the start. A newer app, when there is one, is told first.
  const engineOnly = state.phase !== 'ready' && state.phase !== 'available' && state.engineReady
  const key = engineOnly ? ENGINE_KEY : version
  if ((state.phase !== 'ready' && state.phase !== 'available' && !engineOnly) || hidden === key) return null

  const restart = (force: boolean) => {
    setBusy(true)
    Promise.resolve()
      .then(() => window.nisso.updateRestart(force))
      .then((r) => setAsking(r === 'confirm'))
      .catch(() => setAsking(false))
      .finally(() => setBusy(false))
  }
  const download = () => {
    setBusy(true)
    Promise.resolve()
      .then(() => window.nisso.updateDownload())
      .then((s) => s && setState(s))
      .catch(() => {})
      .finally(() => setBusy(false))
  }
  const lines = notesFor(state.notes, i18n.language as Lang)
  // No notes in the feed: no link that leads nowhere.
  const notes = !engineOnly && lines.length > 0 && (
    <button type="button" className="update-link" aria-expanded={open} aria-controls={open ? notesId : undefined} onClick={() => setOpen(!open)}>
      {t('updates.banner.notes')}
    </button>
  )
  const list = open && !engineOnly && lines.length > 0 && (
    <ul id={notesId} className="update-notes">
      {lines.map((n, i) => (
        <li key={i}>{n}</li>
      ))}
    </ul>
  )
  const body = engineOnly
    ? t('updates.banner.engineBody')
    : state.installing
      ? t('updates.banner.installingBody')
      : state.manual
        ? t('updates.banner.manual')
        : t(state.engineLater ? 'updates.banner.readyEngineLater' : 'updates.banner.readyBody')
  const later = (
    <button type="button" className="btn btn-ghost" onClick={() => dismiss(key)}>
      {t('updates.banner.later')}
    </button>
  )

  return (
    <div className="conn-banner-wrap">
      {state.phase === 'available' ? (
        <div className="conn-banner update-banner" role="status">
          <Download className="update-ico" size={16} strokeWidth={1.8} aria-hidden="true" />
          <span className="update-text">{t('updates.banner.available', { version })}</span>
          {notes}
          {later}
          <button type="button" className="btn" disabled={busy} onClick={download}>
            {t('updates.banner.download')}
          </button>
          {list}
        </div>
      ) : (
        <div className="conn-banner update-banner" role="status">
          <RefreshCw className={state.installing ? 'update-ico update-ico-spin' : 'update-ico'} size={16} strokeWidth={1.8} aria-hidden="true" />
          <span className="update-text">
            <strong>{engineOnly ? t('updates.banner.engineTitle') : t('updates.banner.readyTitle', { version })}</strong> {body}
            {state.error && <span className="update-error">{errorText(state.error)}</span>}
          </span>
          {notes}
          {!state.installing && later}
          <button type="button" className="btn" disabled={busy || state.installing} onClick={() => restart(false)}>
            {state.installing ? t('updates.banner.installing') : t('updates.banner.restart')}
          </button>
          {list}
        </div>
      )}
      {asking && !state.installing && (
        <div className="conn-banner update-confirm" role="alertdialog" aria-modal="true" aria-label={t('updates.busy.title')}>
          <strong>{t('updates.busy.title')}</strong>
          <span>{t('updates.busy.body')}</span>
          <button type="button" className="btn" disabled={busy} onClick={() => restart(true)}>
            {t('updates.busy.confirm')}
          </button>
          <button type="button" className="btn btn-ghost" onClick={() => setAsking(false)}>
            {t('updates.busy.cancel')}
          </button>
        </div>
      )}
    </div>
  )
}
