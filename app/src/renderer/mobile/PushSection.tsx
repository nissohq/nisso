import { useCallback, useEffect, useRef, useState } from 'react'
import type { Bridge } from './MobileApp'
import { disablePush, enablePush, pushSupport, type PushClient } from './push-client'
import type { PushWhen, PushWhenState } from '../../shared/mobile'
import { useT } from '../i18n/I18nProvider'
import { errorText } from '../ui/errorText'

export type PushSectionClient = PushClient & Pick<Bridge, 'pushWhen' | 'setPushWhen' | 'onLink'>

const WHEN_KEYS = {
  away: 'mobile.push.when.away',
  always: 'mobile.push.when.always',
  never: 'mobile.push.when.never'
} as const satisfies Record<PushWhen, string>

export function PushSection({
  client = (window as unknown as { __nissoBridge: PushSectionClient }).__nissoBridge,
  registration = navigator.serviceWorker?.ready
}: {
  client?: PushSectionClient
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

  const [choice, setChoice] = useState<PushWhenState | null>(null)
  const changes = useRef(0)
  /** Only the newest answer counts. No choice, and no word of it, without one. */
  const readChoice = useCallback(
    async (then?: (c: PushWhenState | null) => void): Promise<void> => {
      const n = ++changes.current
      const c = await client.pushWhen().catch(() => undefined)
      if (c === undefined || n !== changes.current) return
      setChoice(c)
      then?.(c)
    },
    [client]
  )
  // Asked again whenever the machine is back: it may have been out of reach, or updated.
  useEffect(() => {
    if (!subscribed) return
    const off = client.onLink((s) => void (s === 'up' && readChoice()))
    return () => {
      changes.current++
      off()
    }
  }, [client, subscribed, readChoice])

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

  const onWhen = (when: PushWhen): void => {
    // Not `disabled` meanwhile: that would take the focus away.
    if (busy) return
    let stored = false
    void run(async () => {
      const c = await client.setPushWhen(when)
      // An answer that was asked for before this is out of date.
      changes.current++
      setChoice(c)
      stored = true
    }).then(() => {
      // It may have been stored all the same, with only the answer lost: then there is no error.
      if (!stored) void readChoice((now) => now?.when === when && setNote(null))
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
        {choice && (
          <div role="radiogroup" aria-labelledby="m-push-when">
            <p className="m-push-note" id="m-push-when">
              {t('mobile.push.when.label')}
            </p>
            {choice.choices.map((w) => (
              <label key={w} className="m-push-when">
                <input type="radio" name="push-when" checked={w === choice.when} aria-disabled={busy} onChange={() => onWhen(w)} />
                {t(WHEN_KEYS[w])}
              </label>
            ))}
          </div>
        )}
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
