import { isOnMac } from '../mobile/platform'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { adminErrorText, type ModelInfo, type ModelOptions } from '../../shared/admin'
import { ModelSelectorContent, ModelSelectorList, ModelSelectorRoot, ModelSelectorTrigger } from '../components/assistant-ui/elements/model-selector'
import { ConfirmRow } from '../manage/ConfirmRow'
import { ProviderLogo } from '../lib/providerLogos'
import { PlaceChip } from './panel/PlaceChip'
import { useT } from '../i18n/I18nProvider'

const EFFORTS = [
  { value: 'low', label: 'chat.effort.low' },
  { value: 'medium', label: 'chat.effort.medium' },
  { value: 'high', label: 'chat.effort.high' }
] as const

type Stage = null | { kind: 'ask' } | { kind: 'server'; message: string; provider: string; model: string }

interface Props {
  profile: string
  /** false = new conversation: the choice is handed up, the server is not touched. */
  hasSession: boolean
  onModelChosen: (model: string) => void
  /** Friendly profile label shown next to the model (e.g. 'Default' or the bot name). */
  profileLabel?: string
  /** Increment to open the switcher (Cmd+Shift+M). */
  openToken?: number
  /** Rendered before the model button with the model's context window (the context meter). */
  renderContext?: (contextWindow: number) => ReactNode
  /** The conversation's Info key; the ◍ chip opens the Screen tab there. Null: a new conversation, the chip is read-only text. */
  sessionKey?: string | null
}

/** Compact `model · profile ▾` control in the composer toolbar; opens the model switcher popover. */
export function ComposerTools({ profile, hasSession, onModelChosen, profileLabel, openToken = 0, renderContext, sessionKey = null }: Props) {
  const { t } = useT()
  const [info, setInfo] = useState<ModelInfo | null>(null)
  const [options, setOptions] = useState<ModelOptions | null>(null)
  const [failed, setFailed] = useState(false)
  const [provider, setProvider] = useState('')
  const [model, setModel] = useState('')
  const [stage, setStage] = useState<Stage>(null)
  const [busy, setBusy] = useState(false)
  const [saved, setSaved] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [open, setOpen] = useState(false)
  const [effort, setEffort] = useState('medium')
  const [effortBusy, setEffortBusy] = useState(false)
  const [effortSaved, setEffortSaved] = useState(false)
  const [effortError, setEffortError] = useState<string | null>(null)
  const gen = useRef(0)
  const root = useRef<HTMLDivElement>(null)
  /** Picking a model in an existing conversation must keep the popover open for Save/ConfirmRow. */
  const keepOpen = useRef(false)

  useEffect(() => {
    if (openToken > 0) {
      setOpen(true)
      root.current?.querySelector<HTMLButtonElement>('[data-slot="model-selector-trigger"]')?.focus()
    }
  }, [openToken])

  useEffect(() => {
    const g = ++gen.current
    setInfo(null)
    setOptions(null)
    setFailed(false)
    setStage(null)
    setBusy(false)
    setSaved(false)
    setError(null)
    setEffortBusy(false)
    setEffortSaved(false)
    setEffortError(null)
    try {
      Promise.all([window.nisso.adminModelInfo(profile), window.nisso.adminModelOptions(profile)])
        .then(([i, o]) => {
          if (g !== gen.current) return
          setInfo(i)
          setOptions(o)
          setProvider(o.provider)
          setModel(o.model)
          if (i.effort) setEffort(i.effort)
        })
        .catch(() => g === gen.current && setFailed(true))
    } catch {
      setFailed(true)
    }
  }, [profile])

  if (failed || !info || !options) return null

  // New conversation: session.create carries only a model, so offer the current provider's models only.
  const activeProvider = hasSession ? provider : options.provider
  const models = options.providers.find((p) => p.slug === activeProvider)?.models ?? []
  const choices = model && !models.includes(model) ? [model, ...models] : models
  const unchanged = provider === options.provider && model === options.model
  const label = profileLabel || (profile === 'default' ? t('chat.defaultProfile') : profile)

  const choose = (prov: string, mod: string) => {
    setProvider(prov)
    setModel(mod)
    setStage(null)
    setSaved(false)
    if (!hasSession && mod) onModelChosen(mod)
    else keepOpen.current = true
  }

  const onOpenChange = (next: boolean) => {
    if (!next && keepOpen.current) {
      keepOpen.current = false
      return
    }
    setOpen(next)
  }

  const activeName = options.providers.find((p) => p.slug === activeProvider)?.name ?? activeProvider
  const modelOptions = choices.map((m) => ({ id: m, name: m, icon: <ProviderLogo slug={activeProvider} name={activeName} size={13} /> }))

  const pickProvider = (slug: string) => {
    const p = options.providers.find((x) => x.slug === slug)
    choose(slug, p?.isCurrent ? options.model : (p?.models[0] ?? ''))
  }

  const send = (confirm: boolean, prov: string, mod: string) => {
    if (busy) return
    const g = gen.current
    setBusy(true)
    setError(null)
    window.nisso
      .adminSetModel(prov, mod, confirm, profile)
      .then((r) => {
        if (g !== gen.current) return
        if ('confirmRequired' in r) {
          setStage({
            kind: 'server',
            message: r.message,
            provider: prov,
            model: mod
          })
          return
        }
        setStage(null)
        setSaved(true)
      })
      .catch((e) => {
        if (g !== gen.current) return
        setStage(null)
        setError(adminErrorText(e) || t('manage.failed'))
      })
      .finally(() => g === gen.current && setBusy(false))
  }

  const chooseEffort = (next: string) => {
    if (effortBusy || next === effort) return
    const g = gen.current
    const prev = effort
    setEffort(next)
    setEffortBusy(true)
    setEffortSaved(false)
    setEffortError(null)
    window.nisso
      .adminSetModelEffort(next, profile)
      .then(() => g === gen.current && setEffortSaved(true))
      .catch((e) => {
        if (g !== gen.current) return
        setEffort(prev)
        setEffortError(adminErrorText(e) || t('manage.failed'))
      })
      .finally(() => g === gen.current && setEffortBusy(false))
  }

  return (
    <div className="composer-tools" ref={root}>
      {renderContext?.(info.effectiveContextLength)}
      <ModelSelectorRoot
        models={modelOptions}
        value={model || options.model}
        onValueChange={(m) => choose(activeProvider, m)}
        open={open}
        onOpenChange={onOpenChange}
      >
        <ModelSelectorTrigger
          variant="ghost"
          size="sm"
          className="composer-model"
          aria-expanded={open}
          aria-label={t('chat.modelAria', { model: model || options.model, label })}
        >
          <ProviderLogo slug={activeProvider} name={activeName} size={13} />
          <span className="composer-model-name">{`${model || options.model} · ${label}`}</span>
        </ModelSelectorTrigger>
        <ModelSelectorContent searchable={false} className="composer-pop" aria-label={t('chat.cmd.model')}>
          {hasSession && (
            <div className="composer-pop-body">
              <div className="provider-list" role="radiogroup" aria-label="Provider">
                {options.providers.map((p) => (
                  <button
                    key={p.slug}
                    type="button"
                    role="radio"
                    aria-checked={p.slug === provider}
                    className={`provider-opt${p.slug === provider ? ' on' : ''}`}
                    disabled={busy}
                    title={p.name}
                    onClick={() => pickProvider(p.slug)}
                  >
                    <ProviderLogo slug={p.slug} name={p.name} size={14} />
                    <span className="provider-opt-name">{p.name}</span>
                  </button>
                ))}
              </div>
            </div>
          )}
          <ModelSelectorList aria-label={t('bots.setup.model')} />
          <div className="composer-pop-body">
            {hasSession && (
              <button type="button" className="btn-ghost" disabled={busy || !model || unchanged || stage !== null} onClick={() => setStage({ kind: 'ask' })}>
                {t('common.save')}
              </button>
            )}
            {stage?.kind === 'ask' && !busy && <ConfirmRow onYes={() => send(false, provider, model)} onNo={() => setStage(null)} />}
            {stage?.kind === 'server' && !busy && (
              <ConfirmRow text={stage.message} onYes={() => send(true, stage.provider, stage.model)} onNo={() => setStage(null)} />
            )}
            {error && <span role="alert">{error}</span>}
            {saved && <span>{t('manage.newSessions')}</span>}
            <div className="composer-effort" role="radiogroup" aria-label="Effort">
              {EFFORTS.map((x) => (
                <button
                  key={x.value}
                  type="button"
                  role="radio"
                  aria-checked={effort === x.value}
                  className={`composer-effort-opt${effort === x.value ? ' on' : ''}`}
                  disabled={effortBusy}
                  onClick={() => chooseEffort(x.value)}
                >
                  {t(x.label)}
                </button>
              ))}
            </div>
            {effortError && <span role="alert">{effortError}</span>}
            {effortSaved && <span>{t('manage.newSessions')}</span>}
          </div>
        </ModelSelectorContent>
      </ModelSelectorRoot>
      {isOnMac() && <PlaceChip profile={profile} sessionKey={sessionKey} />}
    </div>
  )
}
