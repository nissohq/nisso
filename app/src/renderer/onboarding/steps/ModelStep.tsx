import { useEffect, useState } from 'react'
import { isHealthy, type EngineInfo } from '../../../shared/engine'
import type { BrandCard, ProviderCard, ProviderChoices } from '../../../shared/onboarding'
import { useT } from '../../i18n/I18nProvider'
import { errorText } from '../../ui/errorText'
import { Frame } from '../Frame'
import type { StepProps } from '../types'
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

/** Built-in: the brand cards (subscription or key), the other providers, a key form (the key lives only in this
 * component's state). */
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
  const [key, setKey] = useState('')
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
  // The key never outlives the step.
  useEffect(() => () => setKey(''), [])

  /** The key form's provider: the picked brand's key method, or a picked other provider. */
  const keyTarget: { provider: string; name: string; keyUrl: string | null } | null = brand
    ? method === 'key' && brand.key
      ? { provider: brand.key.provider, name: BRAND_NAME[brand.brand], keyUrl: brand.key.keyUrl }
      : null
    : other && other.auth === 'key'
      ? { provider: other.slug, name: other.name, keyUrl: other.keyUrl }
      : null

  const save = async () => {
    if (!keyTarget || !key.trim() || saving) return
    setSaving(true)
    p.setError(null)
    try {
      setSaved(await window.nisso.onboardingSaveKey(keyTarget.provider, key))
    } catch (e) {
      p.setError(errorText(e))
    } finally {
      setKey('')
      setSaving(false)
    }
  }

  const reset = () => {
    setSaved(null)
    setKey('')
    p.setError(null)
  }
  const pickBrand = (c: BrandCard) => {
    setBrand(c)
    setOther(null)
    setMethod(c.subscription ? 'sub' : 'key')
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
            <div className="bc-field ob-field">
              <label className="bc-label" htmlFor="ob-key">
                {t('onboarding.model.keyLabel', { name: keyTarget.name })}
              </label>
              <div className="bc-field-row">
                <input
                  id="ob-key"
                  className="bc-input is-mono"
                  type="password"
                  autoComplete="off"
                  spellCheck={false}
                  value={key}
                  onChange={(e) => setKey(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void save()
                  }}
                />
                <button
                  type="button"
                  className="bc-side"
                  onClick={() =>
                    void Promise.resolve()
                      .then(() => navigator.clipboard.readText())
                      .then((v) => setKey(v))
                      .catch(() => undefined)
                  }
                >
                  {t('onboarding.model.paste')}
                </button>
              </div>
              <div className="ob-row">
                <button type="button" className="bc-btn is-primary is-sm" onClick={() => void save()} disabled={saving || !key.trim()}>
                  {saving ? t('onboarding.model.saving') : t('onboarding.model.save')}
                </button>
                {keyTarget.keyUrl ? (
                  <button type="button" className="bc-btn is-link is-sm" onClick={() => void window.nisso.openExternal(keyTarget.keyUrl as string)}>
                    {t('onboarding.model.whereKey')}
                  </button>
                ) : null}
              </div>
            </div>
          ) : null}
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
