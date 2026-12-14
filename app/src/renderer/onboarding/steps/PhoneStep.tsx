import { useState } from 'react'
import { MobileSection } from '../../manage/MobileSection'
import { useT } from '../../i18n/I18nProvider'
import { Frame } from '../Frame'
import type { StepProps } from '../types'

/** Optional phone pairing: the existing Settings pairing section, embedded as-is. "Later" is the default. */
export function PhoneStep(p: StepProps) {
  const { t } = useT()
  const [pairing, setPairing] = useState(false)
  const next = () => void p.advance({ step: 'phone' })
  return (
    <Frame
      p={p}
      onNext={next}
      nextLabel={pairing ? t('onboarding.next') : t('onboarding.phone.later')}
      sub={t('onboarding.phone.hint')}
      actions={
        pairing ? null : (
          <button type="button" className="bc-btn" onClick={() => setPairing(true)}>
            {t('onboarding.phone.pairNow')}
          </button>
        )
      }
    >
      <div className="bc-h">
        <b>{t('onboarding.phone.question')}</b>
      </div>
      {pairing ? <MobileSection /> : null}
    </Frame>
  )
}
