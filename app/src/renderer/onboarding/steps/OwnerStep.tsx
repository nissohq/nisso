import { useEffect, useState } from 'react'
import { useT } from '../../i18n/I18nProvider'
import { Frame } from '../Frame'
import type { StepProps } from '../types'

/** Your name: prefilled with the current ownerName (26's account-name heuristic on a fresh install). */
export function OwnerStep(p: StepProps) {
  const { t } = useT()
  const [name, setName] = useState<string | null>(null)
  useEffect(() => {
    if (name === null && p.prefs) setName(p.prefs.ownerName)
  }, [p.prefs, name])
  const value = name ?? ''
  const next = () => void p.advance({ step: 'owner', ownerName: value.trim() })
  return (
    <Frame p={p} onNext={next} nextDisabled={!value.trim()} sub={t('onboarding.owner.hint')}>
      <label className="bc-field ob-field">
        <span className="bc-h">
          <b>{t('onboarding.owner.question')}</b>
        </span>
        <input
          className="bc-input"
          value={value}
          maxLength={60}
          placeholder={t('onboarding.owner.placeholder')}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && value.trim()) next()
          }}
        />
      </label>
    </Frame>
  )
}
