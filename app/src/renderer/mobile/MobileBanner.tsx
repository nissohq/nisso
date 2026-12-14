import { useState } from 'react'
import { useT } from '../i18n/I18nProvider'
import { errorText } from '../ui/errorText'
import type { ConnState, NissoApi } from '../../shared/ipc'

export function MobileBanner({ link, conn, api }: { link: 'up' | 'down'; conn: ConnState | null; api: NissoApi }) {
  const { t } = useT()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  if (link === 'down') {
    return (
      <div className="m-banner" role="status">
        <span>{t('mobile.banner.macDown')}</span>
      </div>
    )
  }
  if (conn?.server === 'up' && conn.auth === 'signed-out') {
    return (
      <div className="m-banner" role="status">
        <span>{t('mobile.banner.signedOut')}</span>
      </div>
    )
  }
  if (conn?.server !== 'down') return null
  return (
    <div className="m-banner" role="status">
      <span>{t('mobile.banner.engineDown')}</span>
      <button
        type="button"
        className="m-btn"
        disabled={busy}
        onClick={() => {
          setBusy(true)
          setError(null)
          api
            .restartServer()
            .catch((e: unknown) => setError(errorText(e)))
            .finally(() => setBusy(false))
        }}
      >
        {t('shell.conn.restart')}
      </button>
      {error && <p role="alert">{error}</p>}
    </div>
  )
}
