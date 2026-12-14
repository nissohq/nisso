import { useState } from 'react'
import { TONES, type Tone } from '../../../shared/onboarding'
import { useT } from '../../i18n/I18nProvider'
import { Frame } from '../Frame'
import type { StepProps } from '../types'

export const TONE_KEYS: Record<Tone, string> = {
  concise: 'onboarding.assistant.tones.concise',
  friendly: 'onboarding.assistant.tones.friendly',
  detailed: 'onboarding.assistant.tones.detailed'
}
const TONE_DESC_KEYS: Record<Tone, string> = {
  concise: 'onboarding.assistant.toneDesc.concise',
  friendly: 'onboarding.assistant.toneDesc.friendly',
  detailed: 'onboarding.assistant.toneDesc.detailed'
}

/** The main assistant's name, tone and line of business; main builds its SOUL. With a personality that came over from
 * another assistant only the name is asked, until the user wants to write a new one. */
export function AssistantStep(p: StepProps) {
  const { t } = useT()
  const [name, setName] = useState(p.state.draft.assistantName)
  const [tone, setTone] = useState<Tone | null>(p.state.draft.tone)
  const [business, setBusiness] = useState(p.state.draft.business)
  const [soulAsk, setSoulAsk] = useState(false)
  const [isRewriting, setIsRewriting] = useState(false)
  const isKept = p.state.importedPersona && !isRewriting
  const ok = !!name.trim() && (isKept || tone !== null)
  const send = async (extra: { confirm?: true; keepSoul?: true } = {}) => {
    if (!ok) return
    setSoulAsk(false)
    if (isKept) return void (await p.advance({ step: 'assistant', assistantName: name.trim() }))
    if (!tone) return
    const r = await p.advance({ step: 'assistant', assistantName: name.trim(), tone, business: business.trim(), ...(isRewriting && { confirm: true as const }), ...extra })
    // I5: a SOUL.md edited by hand is never overwritten unasked.
    if (r && !r.ok && 'confirmRequired' in r && r.confirmRequired === 'soulOverwrite') setSoulAsk(true)
  }
  return (
    <Frame p={p} onNext={() => void send()} nextDisabled={!ok || soulAsk}>
      {soulAsk ? (
        <div className="ob-note" role="alertdialog" aria-label={t('onboarding.assistant.soulEdited')}>
          <p>{t('onboarding.assistant.soulEdited')}</p>
          <div className="ob-row">
            <button type="button" className="bc-btn is-sm is-primary" autoFocus onClick={() => void send({ keepSoul: true })}>
              {t('onboarding.assistant.soulKeep')}
            </button>
            <button type="button" className="bc-btn is-sm" onClick={() => void send({ confirm: true })}>
              {t('onboarding.assistant.soulOverwrite')}
            </button>
          </div>
        </div>
      ) : null}
      <div className="bc-field ob-field">
        <label className="bc-label" htmlFor="ob-name">
          {t('onboarding.assistant.name')}
        </label>
        <input id="ob-name" className="bc-input" value={name} maxLength={60} onChange={(e) => setName(e.target.value)} />
      </div>
      {p.state.importedPersona && (
        <div className="ob-note ob-sub">
          <span>{t(isKept ? 'onboarding.assistant.imported' : 'onboarding.assistant.replacesImported')}</span>
          <div className="ob-row">
            <button type="button" className="bc-btn is-sm" onClick={() => setIsRewriting(isKept)}>
              {t(isKept ? 'onboarding.assistant.writeNew' : 'onboarding.assistant.keepImported')}
            </button>
          </div>
        </div>
      )}
      {!isKept && (
        <>
          <div className="bc-field">
            <span className="bc-label">{t('onboarding.assistant.tone')}</span>
            <div className="ob-tones">
              {TONES.map((k) => (
                <button key={k} type="button" className="bc-tpl" aria-pressed={tone === k} onClick={() => setTone(k)}>
                  <b>{t(TONE_KEYS[k])}</b>
                  <span className="bc-tpl-d">{t(TONE_DESC_KEYS[k])}</span>
                </button>
              ))}
            </div>
          </div>
          <div className="bc-field ob-field">
            <label className="bc-label" htmlFor="ob-business">
              {t('onboarding.assistant.business')}
            </label>
            <input
              id="ob-business"
              className="bc-input"
              value={business}
              maxLength={300}
              placeholder={t('onboarding.assistant.businessPlaceholder')}
              onChange={(e) => setBusiness(e.target.value)}
            />
            <span className="bc-hint">{t('onboarding.assistant.businessHint')}</span>
          </div>
        </>
      )}
    </Frame>
  )
}
