import { useEffect, useRef, useState } from 'react'
import type { BrandCard } from '../../shared/onboarding'
import { useT } from '../i18n/I18nProvider'
import { KeyForm } from '../onboarding/steps/KeyForm'
import { LocalButton, LocalModels } from '../onboarding/steps/LocalModels'
import { BRAND_NAME, BrandButton, ClaudeSubscription, DeviceSubscription, type Saved } from '../onboarding/steps/ModelChoices'
import { isVpsView } from '../mobile/platform'
import { Note } from '../settings/ui'
import '../bots/create/bot-create.css'
import '../onboarding/onboarding.css'

/** Settings › Model: the setup's cards again, for the bot on screen. On the Mac keys and
 * local models only: a subscription is signed in to in the setup. A VPS has no setup of its own, so there it is here too. */
export function AddProvider({ profile, disabled, onBusy, onSaved }: { profile: string; disabled: boolean; onBusy: (busy: boolean) => void; onSaved: () => void }) {
  const { t } = useT()
  const [cards, setCards] = useState<BrandCard[] | null>(null)
  const [picked, setPicked] = useState<BrandCard | 'local' | null>(null)
  const [saved, setSaved] = useState<Saved | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [working, setWorking] = useState(false)
  const [method, setMethod] = useState<'sub' | 'key'>('sub')
  /** Another bot may be on screen when a slow model is ready: its page must not hear of it. */
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  const busy = (b: boolean) => {
    if (!mounted.current) return
    setWorking(b)
    onBusy(b)
  }

  useEffect(() => {
    let live = true
    void Promise.resolve()
      .then(() => window.nisso.onboardingProviders())
      .then((c) => live && setCards(isVpsView() ? c.brands : c.brands.filter((b) => b.key).map((b) => ({ ...b, subscription: null }))))
      .catch(() => {
        if (!live) return
        setCards([])
        setError(t('onboarding.model.loadFailed'))
      })
    return () => {
      live = false
    }
  }, [t])

  const pick = (p: BrandCard | 'local') => {
    setPicked(p)
    setMethod(p !== 'local' && p.subscription ? 'sub' : 'key')
    setSaved(null)
    setError(null)
  }
  const done = (s: Saved) => {
    if (!mounted.current) return
    setSaved(s)
    onSaved()
  }

  const card = picked && picked !== 'local' ? picked : null
  return (
    <fieldset className="ob-add" disabled={disabled}>
      <fieldset className="ob-providers" disabled={working}>
        {(cards ?? []).map((c) => (
          <BrandButton key={c.brand} card={c} picked={picked !== 'local' && picked?.brand === c.brand} onPick={() => pick(c)} />
        ))}
        <LocalButton picked={picked === 'local'} onPick={() => pick('local')} />
      </fieldset>
      {picked === 'local' && !saved ? <LocalModels use={(c) => window.nisso.modelUseLocal(c, profile)} onBusy={busy} onSaved={done} setError={setError} /> : null}
      {card?.subscription && card.key ? (
        <div className="ob-methods" role="radiogroup" aria-label={t('onboarding.model.method')}>
          {(['sub', 'key'] as const).map((m) => (
            <button
              key={m}
              type="button"
              role="radio"
              aria-checked={method === m}
              className="ob-method"
              onClick={() => {
                setMethod(m)
                setSaved(null)
                setError(null)
              }}
            >
              {m === 'sub' ? t(card.brand === 'claude' ? 'onboarding.model.subClaude' : 'onboarding.model.subOpenai') : t('onboarding.model.methodKey')}
            </button>
          ))}
        </div>
      ) : null}
      {card?.subscription && method === 'sub' && !saved ? (
        card.subscription.flow === 'claude-cli' ? (
          <ClaudeSubscription key="claude" provider={card.subscription.provider} profile={profile} onSaved={done} setError={setError} />
        ) : (
          <DeviceSubscription key={card.brand} provider={card.subscription.provider} profile={profile} onSaved={done} setError={setError} />
        )
      ) : null}
      {picked && picked !== 'local' && picked.key && method === 'key' && !saved ? (
        <KeyForm
          key={picked.brand}
          target={{ provider: picked.key.provider, name: BRAND_NAME[picked.brand], keyUrl: picked.key.keyUrl }}
          save={(provider, key) => window.nisso.modelAddKey(provider, key, profile)}
          onBusy={busy}
          onStart={() => setError(null)}
          onSaved={done}
          setError={setError}
        />
      ) : null}
      {error ? <Note tone="bad" role="alert">{error}</Note> : null}
      {saved ? <Note role="status">{t('manage.model.added', { model: saved.model })}</Note> : null}
    </fieldset>
  )
}
