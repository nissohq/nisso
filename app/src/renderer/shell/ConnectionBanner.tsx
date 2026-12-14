import { useState } from 'react'
import { useT } from '../i18n/I18nProvider'
import { errorText } from '../ui/errorText'

export function ConnectionBanner({ onRestart }: { onRestart: () => Promise<void> }) {
  const { t } = useT()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  return (
    <div className="conn-banner-wrap">
      <div className="conn-banner" role="status">
        <span>{t('shell.conn.down')}</span>
        <button
          type="button"
          className="btn"
          disabled={busy}
          onClick={() => {
            setBusy(true)
            setError(null)
            onRestart()
              .catch((e: unknown) => setError(errorText(e)))
              .finally(() => setBusy(false))
          }}
        >
          {t('shell.conn.restart')}
        </button>
      </div>
      {error && (
        <p className="conn-error" role="alert">
          {error}
        </p>
      )}
    </div>
  )
}

/** Muted, non-blocking line: the kanban notification feed has not been live for a while. */
export function FeedNotice() {
  const { t } = useT()
  return (
    <p className="feed-notice" role="status">
      {t('shell.conn.feed')}
    </p>
  )
}
