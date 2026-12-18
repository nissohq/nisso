import { useState } from 'react'
import { useT } from '../i18n/I18nProvider'
import { errorText } from '../ui/errorText'

/** Spec https pairing §6.5: the phone removes itself from the machine it is paired with (its key and its push go too). Shown only with a key. */
export function UnpairSection({ client = (window as unknown as { __nissoBridge?: { unpair?: () => Promise<void> } }).__nissoBridge }: { client?: { unpair?: () => Promise<void> } }) {
  const { t } = useT()
  const [sure, setSure] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const unpair = client?.unpair
  if (!unpair) return null
  const go = (): void => {
    if (!sure) return setSure(true)
    setBusy(true)
    setError(null)
    unpair()
      .catch((e) => setError(errorText(e)))
      .finally(() => setBusy(false))
  }
  return (
    <section className="m-push" aria-label={t('mobile.unpair.title')}>
      <h2 className="m-push-title">{t('mobile.unpair.title')}</h2>
      <p className="m-push-note">{t(sure ? 'mobile.unpair.sure' : 'mobile.unpair.desc')}</p>
      <button type="button" className="m-btn" disabled={busy} onClick={go}>
        {t(sure ? 'mobile.unpair.confirm' : 'mobile.unpair.go')}
      </button>
      {error && (
        <p className="m-push-note" role="alert">
          {error}
        </p>
      )}
    </section>
  )
}
