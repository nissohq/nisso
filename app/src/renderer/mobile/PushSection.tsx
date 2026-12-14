import { useEffect, useState } from 'react'
import { disablePush, enablePush, pushSupport, type PushClient } from './push-client'
import { useT } from '../i18n/I18nProvider'
import { errorText } from '../ui/errorText'

export function PushSection({
  client = (window as unknown as { __nissoBridge: PushClient }).__nissoBridge,
  registration = navigator.serviceWorker?.ready
}: {
  client?: PushClient
  registration?: Promise<ServiceWorkerRegistration>
}) {
  const { t } = useT()
  const support = pushSupport()
  const [subscribed, setSubscribed] = useState(false)
  const [denied, setDenied] = useState(support === 'ok' && Notification.permission === 'denied')
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState<{ text: string; error: boolean } | null>(null)

  useEffect(() => {
    if (support !== 'ok' || !registration) return
    let live = true
    registration
      .then((r) => r.pushManager.getSubscription())
      .then((s) => live && setSubscribed(!!s))
      .catch(() => {})
    return () => {
      live = false
    }
  }, [support, registration])

  async function run(fn: () => Promise<void>): Promise<void> {
    setBusy(true)
    setNote(null)
    try {
      await fn()
    } catch (e) {
      setNote({ text: errorText(e) || t('mobile.push.error'), error: true })
    } finally {
      setBusy(false)
    }
  }

  // requestPermission must be the first call of the handler (enablePush starts with it): no await before.
  const onEnable = (): void => {
    void run(async () => {
      const r = await enablePush(client, registration!)
      if (r === 'denied') setDenied(true)
      else setSubscribed(true)
    })
  }

  let body
  if (support === 'unsupported') body = <p className="m-push-note">{t('mobile.push.unsupported')}</p>
  else if (support === 'not-standalone') body = <p className="m-push-note">{t('mobile.push.notStandalone')}</p>
  else if (denied) body = <p className="m-push-note">{t('mobile.push.denied')}</p>
  else if (!subscribed)
    body = (
      <button type="button" className="m-btn m-btn-primary" disabled={busy} onClick={onEnable}>
        {busy ? t('mobile.push.enabling') : t('mobile.push.enable')}
      </button>
    )
  else
    body = (
      <>
        <p className="m-push-note">{t('mobile.push.on')}</p>
        <div className="m-push-row">
          <button
            type="button"
            className="m-btn"
            disabled={busy}
            onClick={() =>
              void run(async () => {
                await client.pushTest()
                setNote({ text: t('mobile.push.testSent'), error: false })
              })
            }
          >
            {t('mobile.push.test')}
          </button>
          <button
            type="button"
            className="m-btn"
            disabled={busy}
            onClick={() =>
              void run(async () => {
                await disablePush(client, registration!)
                setSubscribed(false)
              })
            }
          >
            {t('mobile.push.disable')}
          </button>
        </div>
      </>
    )

  return (
    <section className="m-push" aria-label={t('mobile.push.title')}>
      <h2 className="m-push-title">{t('mobile.push.title')}</h2>
      {body}
      {note && (
        <p className="m-push-note" role={note.error ? 'alert' : 'status'}>
          {note.text}
        </p>
      )}
    </section>
  )
}
