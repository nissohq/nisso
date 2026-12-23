import { useEffect, useState } from 'react'
import { isHealthy, type EngineInfo } from '../../../shared/engine'
import type { BrandCard, ProviderCard, ProviderChoices } from '../../../shared/onboarding'
import { useT } from '../../i18n/I18nProvider'
import { Frame } from '../Frame'
import type { StepProps } from '../types'
import { KeyForm } from './KeyForm'
import { LocalButton, LocalModels } from './LocalModels'
import { BRAND_NAME, BrandButton, ClaudeSubscription, DeviceSubscription, type Saved } from './ModelChoices'

/** While the engine is not up, engineInfo is asked again this often: a lost or early push never leaves the step waiting. */
export const ENGINE_POLL_MS = 2_000

const engineUp = (i: EngineInfo | null): boolean => !!i && isHealthy(i.status, i.detail)

function useEngineInfo(): EngineInfo | null {
  const [info, setInfo] = useState<EngineInfo | null>(null)
  const up = engineUp(info)
  useEffect(() => {
    let live = true
    // A push is newer than the first answer still on its way.
    let pushed = false
    Promise.resolve()
      .then(() => window.nisso.engineInfo())
      .then((i) => live && !pushed && setInfo(i))
      .catch(() => undefined)
    const off = window.nisso.onEngineInfo?.((i) => {
      pushed = true
      if (live) setInfo(i)
    })
    return () => {
      live = false
      off?.()
    }
  }, [])
  // The belt: while not up, ask again (a push sent before this window listened, or lost, is never waited on).
  useEffect(() => {
    if (up) return
    let live = true
    const timer = setInterval(() => {
      void Promise.resolve()
        .then(() => window.nisso.engineInfo())
        .then((i) => live && setInfo(i))
        .catch(() => undefined)
    }, ENGINE_POLL_MS)
    return () => {
      live = false
      clearInterval(timer)
    }
  }, [up])
  return info
}

/** Built-in: the brand cards (subscription or key), the other providers, a local model, or a key form. */
export function ModelStep(p: StepProps) {
  const { t } = useT()
  const info = useEngineInfo()
  // Up = usable: also with the gateway held back (degraded/engine.gatewayUnverified), where serve answers.
  const running = engineUp(info)
  // Only a download still going on (or the core not there yet) shows below, in the engine footer.
  const downloading = !!info && (!info.corePack.installed || info.install.running)
  const [choices, setChoices] = useState<ProviderChoices | null>(null)
  const [brand, setBrand] = useState<BrandCard | null>(null)
  const [method, setMethod] = useState<'sub' | 'key'>('sub')
  const [other, setOther] = useState<ProviderCard | null>(null)
  const [local, setLocal] = useState(false)
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState<Saved | null>(null)
  /** A re-run: the model already set on the built-in engine, which may be kept. */
  const [current, setCurrent] = useState<string | null>(null)

  useEffect(() => {
    if (!running) return
    let live = true
    Promise.resolve()
      .then(() => window.nisso.adminModelInfo('default'))
      .then((i) => live && i?.model && setCurrent([i.provider, i.model].filter(Boolean).join('/')))
      .catch(() => undefined)
    return () => {
      live = false
    }
  }, [running])

  useEffect(() => {
    if (!running || choices) return
    let live = true
    Promise.resolve()
      .then(() => window.nisso.onboardingProviders())
      .then((list) => live && setChoices(list))
      .catch(() => live && p.setError(t('onboarding.model.loadFailed')))
    return () => {
      live = false
    }
  }, [running, choices, p, t])

  /** The key form's provider: the picked brand's key method, or a picked other provider. */
  const keyTarget: { provider: string; name: string; keyUrl: string | null } | null = brand
    ? method === 'key' && brand.key
      ? { provider: brand.key.provider, name: BRAND_NAME[brand.brand], keyUrl: brand.key.keyUrl }
      : null
    : other && other.auth === 'key'
      ? { provider: other.slug, name: other.name, keyUrl: other.keyUrl }
      : null

  const reset = () => {
    setSaved(null)
    p.setError(null)
  }
  const pickBrand = (c: BrandCard) => {
    setBrand(c)
    setOther(null)
    setLocal(false)
    setMethod(c.subscription ? 'sub' : 'key')
    reset()
  }
  const pickLocal = () => {
    setLocal(true)
    setBrand(null)
    setOther(null)
    reset()
  }
  const otherCard = (c: ProviderCard) => (
    <button
      key={c.slug}
      type="button"
      className="bc-tpl ob-provider"
      aria-pressed={other?.slug === c.slug}
      disabled={c.auth === 'oauth'}
      onClick={() => {
        setOther(c)
        setBrand(null)
        setLocal(false)
        reset()
      }}
    >
      <span className="bc-tpl-top">
        <b>{c.name}</b>
      </span>
      {c.auth === 'oauth' ? <span className="bc-tpl-m">{t('onboarding.model.oauthLater')}</span> : null}
    </button>
  )
  const onSaved = (s: Saved) => setSaved(s)

  return (
    <Frame
      p={{ ...p, busy: p.busy || saving }}
      onNext={() => {
        if (saved) void p.advance({ step: 'model', provider: saved.provider, model: saved.model })
        else if (current) void p.advance({ step: 'model' })
      }}
      nextDisabled={!saved && !current}
    >
      {!running ? (
        <p className="ob-note" role="status">
          {t(downloading ? 'onboarding.model.waitingEngine' : 'onboarding.model.waitingEngineStart')}
        </p>
      ) : (
        <>
          {current && !saved ? <p className="ob-note">{t('onboarding.model.current', { model: current })}</p> : null}
          <div className="bc-h">
            <b>{t('onboarding.model.pick')}</b>
          </div>
          <div className="ob-providers">
            {(choices?.brands ?? []).map((c) => (
              <BrandButton key={c.brand} card={c} picked={brand?.brand === c.brand} onPick={() => pickBrand(c)} />
            ))}
            {choices ? <LocalButton picked={local} onPick={pickLocal} /> : null}
          </div>
          {brand && brand.subscription && brand.key ? (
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
                    reset()
                  }}
                >
                  {m === 'sub' ? t(brand.brand === 'claude' ? 'onboarding.model.subClaude' : 'onboarding.model.subOpenai') : t('onboarding.model.methodKey')}
                </button>
              ))}
            </div>
          ) : null}
          {brand && method === 'sub' && brand.subscription && !saved ? (
            brand.subscription.flow === 'claude-cli' ? (
              <ClaudeSubscription key="claude" provider={brand.subscription.provider} onSaved={onSaved} setError={p.setError} />
            ) : (
              <DeviceSubscription key={brand.brand} provider={brand.subscription.provider} onSaved={onSaved} setError={p.setError} />
            )
          ) : null}
          {keyTarget ? (
            <KeyForm key={keyTarget.provider} target={keyTarget} save={window.nisso.onboardingSaveKey} onBusy={setSaving} onStart={() => p.setError(null)} onSaved={setSaved} setError={p.setError} />
          ) : null}
          {local && !saved ? <LocalModels use={window.nisso.onboardingUseLocal} onBusy={setSaving} onSaved={setSaved} setError={p.setError} /> : null}
          {saved ? (
            <p className="ob-ok" role="status">
              {t('onboarding.model.saved', { model: saved.model })}
            </p>
          ) : null}
          {choices?.others.length ? (
            <>
              <span className="ob-sub-h">{t('onboarding.model.more')}</span>
              <div className="ob-providers">{choices.others.map(otherCard)}</div>
            </>
          ) : null}
        </>
      )}
    </Frame>
  )
}
