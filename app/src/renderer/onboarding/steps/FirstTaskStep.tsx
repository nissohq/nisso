import { useState } from 'react'
import { FIRST_MESSAGE_KEY } from '../../../shared/onboarding'
import { useT } from '../../i18n/I18nProvider'
import { errorText } from '../../ui/errorText'
import { Frame } from '../Frame'
import type { StepProps } from '../types'

/** One-shot hand-over to App: the chat to open once the wizard closes ('' = a new chat with the main bot). */
export const OPEN_SESSION_KEY = 'nisso.onboarding.openSession'

const remember = (storedId: string) => {
  try {
    sessionStorage.setItem(OPEN_SESSION_KEY, storedId)
  } catch {
    /* storage unavailable: the app opens on Home */
  }
}

/** The first message and the wait for a real reply (spec §9). */
export function FirstTaskStep(p: StepProps) {
  const { t } = useT()
  const [text, setText] = useState(() => t(FIRST_MESSAGE_KEY))
  const [waiting, setWaiting] = useState(false)
  const [failed, setFailed] = useState<string | null>(null)

  const send = async () => {
    if (!text.trim() || waiting) return
    setWaiting(true)
    setFailed(null)
    try {
      const { storedId } = await window.nisso.onboardingFirstTask(text)
      remember(storedId)
      await p.advance({ step: 'firstTask', storedId })
    } catch (e) {
      setFailed(errorText(e))
    } finally {
      setWaiting(false)
    }
  }

  return (
    <Frame p={{ ...p, busy: p.busy || waiting }} onNext={() => void send()} nextDisabled={!text.trim()} nextLabel={t('onboarding.firstTask.send')} sub={t('onboarding.firstTask.hint')}>
      <div className="bc-h">
        <b>{t('onboarding.firstTask.ready')}</b>
      </div>
      <textarea className="bc-input ob-textarea" aria-label={t('onboarding.firstTask.messageLabel')} value={text} onChange={(e) => setText(e.target.value)} disabled={waiting} />
      {waiting ? (
        <p className="ob-wait" role="status">
          {t('onboarding.firstTask.waiting')}
        </p>
      ) : null}
      {failed ? (
        <div className="ob-note" role="alert">
          <p className="ob-err">{failed}</p>
          <div className="ob-row">
            <button type="button" className="bc-btn is-sm" onClick={() => void Promise.resolve().then(() => window.nisso.engineOpenLogs()).catch(() => undefined)}>
              {t('onboarding.firstTask.openLogs')}
            </button>
            <button type="button" className="bc-btn is-sm is-primary" onClick={() => void send()}>
              {t('onboarding.firstTask.retry')}
            </button>
          </div>
        </div>
      ) : null}
    </Frame>
  )
}
