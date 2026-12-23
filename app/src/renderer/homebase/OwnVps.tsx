import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { VpsUpdateRow } from './VpsUpdateRow'
import { CLAUDE_SUBSCRIPTION_PROVIDER } from '../../shared/admin'
import { MAIN_BOT_NAME } from '../../shared/main-bot'
import { TEAM_TEMPLATE_IDS, TONES, type DeviceCodeStart, type DeviceCodeStatus, type ProviderChoices } from '../../shared/onboarding'
import type { OwnAssistantInput, OwnBotInput, OwnVpsState } from '../../shared/own-vps'
import { useT } from '../i18n/I18nProvider'
import { BRAND_NAME } from '../onboarding/steps/ModelChoices'
import { Btn, Group, Note, Row, Seg, Select } from '../settings/ui'
import { errorText } from '../ui/errorText'
import { VpsClaudeGroup } from './VpsClaude'

const call = async <T,>(op: Parameters<typeof window.nisso.homebaseOwnVps>[0], arg?: unknown): Promise<T> => (await window.nisso.homebaseOwnVps(op, arg)) as T

const Bad = ({ text }: { text: string | null }) => (text ? <Note tone="bad" role="alert">{text}</Note> : null)

/** The first setup of a VPS with a Nisso of its own: who the assistant is, what it thinks with, and its team. */
export function OwnVpsSetup() {
  const { t } = useT()
  const [st, setSt] = useState<OwnVpsState | null>(null)
  const [error, setError] = useState<string | null>(null)
  const live = useRef(true)
  const load = useCallback(() => {
    setError(null)
    return call<OwnVpsState>('state').then(
      (s) => live.current && setSt(s),
      (e) => live.current && setError(errorText(e))
    )
  }, [])
  useEffect(() => {
    live.current = true
    void load()
    return () => {
      live.current = false
    }
  }, [load])

  if (!st)
    return (
      <Group title={t('homebase.own.assistant')}>
        {error ? (
          <>
            <Bad text={error} />
            <Row label={t('homebase.own.assistant')}>
              <Btn onClick={() => void load()}>{t('homebase.own.again')}</Btn>
            </Row>
          </>
        ) : (
          <Note role="status">{t('homebase.own.loading')}</Note>
        )}
      </Group>
    )
  return (
    <>
      <Assistant st={st} onSaved={load} />
      <Model st={st} onSaved={load} />
      <Bots st={st} onAdded={load} />
      <Bad text={error} />
    </>
  )
}

function Assistant({ st, onSaved }: { st: OwnVpsState; onSaved: () => Promise<unknown> }) {
  const { t } = useT()
  const [form, setForm] = useState<OwnAssistantInput>({ owner: st.owner, name: st.assistant.name || MAIN_BOT_NAME, tone: st.assistant.tone, business: st.assistant.business })
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const change = (p: Partial<OwnAssistantInput>) => {
    setNote(null)
    setForm((f) => ({ ...f, ...p }))
  }
  const save = (e: FormEvent) => {
    e.preventDefault()
    setBusy(true)
    setNote(null)
    setError(null)
    call<{ kept: boolean }>('assistant', form)
      .then(async (r) => {
        setNote(t(r.kept ? 'homebase.own.kept' : 'homebase.own.saved'))
        await onSaved()
      })
      .catch((x) => setError(errorText(x)))
      .finally(() => setBusy(false))
  }
  const text = (k: 'owner' | 'name' | 'business', label: string, placeholder?: string) => (
    <Row label={label}>
      <input className="st-field vps-field" aria-label={label} placeholder={placeholder} value={form[k]} disabled={busy} onChange={(e) => change({ [k]: e.target.value })} />
    </Row>
  )
  return (
    <form onSubmit={save}>
      <Group title={t('homebase.own.assistant')} desc={t('homebase.own.assistantDesc')}>
        {text('owner', t('homebase.own.owner'))}
        {text('name', t('onboarding.assistant.name'))}
        <Row label={t('homebase.own.tone')} desc={t(`onboarding.assistant.toneDesc.${form.tone}`)}>
          <Seg label={t('homebase.own.tone')} value={form.tone} onChange={(tone) => change({ tone })} options={TONES.map((x) => ({ value: x, label: t(`onboarding.assistant.tones.${x}`) }))} />
        </Row>
        {text('business', t('onboarding.assistant.business'), t('onboarding.assistant.businessPlaceholder'))}
        <Row label="">
          <button type="submit" className="st-btn" disabled={busy || !form.owner.trim() || !form.name.trim()}>
            {t(busy ? 'homebase.own.saving' : 'homebase.own.save')}
          </button>
        </Row>
        {note && <Note role="status">{note}</Note>}
        <Bad text={error} />
      </Group>
    </form>
  )
}

function Model({ st, onSaved }: { st: OwnVpsState; onSaved: () => Promise<unknown> }) {
  const { t } = useT()
  const [choices, setChoices] = useState<ProviderChoices | null>(null)
  const [provider, setProvider] = useState('')
  const [key, setKey] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let live = true
    call<ProviderChoices>('choices').then(
      (c) => live && setChoices(c),
      (e) => live && setError(errorText(e))
    )
    return () => {
      live = false
    }
  }, [])

  const run = (fn: () => Promise<unknown>) => {
    setBusy(true)
    setError(null)
    fn()
      .then(onSaved)
      .catch((e) => setError(errorText(e)))
      .finally(() => {
        // Typed once, sent once: it is not kept on the screen either.
        setKey('')
        setBusy(false)
      })
  }
  const useClaude = () => run(() => call('use', { provider: CLAUDE_SUBSCRIPTION_PROVIDER }))
  const keyed = [
    ...(choices?.brands ?? []).flatMap((b) => (b.key ? [{ slug: b.key.provider, name: BRAND_NAME[b.brand], keyUrl: b.key.keyUrl }] : [])),
    ...(choices?.others ?? []).map((o) => ({ slug: o.slug, name: o.name, keyUrl: o.keyUrl }))
  ]
  const picked = keyed.find((k) => k.slug === provider) ?? keyed[0]
  const device = choices?.brands.find((b) => b.brand === 'openai')?.subscription?.provider
  const onClaude = st.model?.provider === CLAUDE_SUBSCRIPTION_PROVIDER

  return (
    <>
      <Group title={t('homebase.own.model')} desc={t('homebase.own.modelDesc')}>
        <Note role="status">{busy ? t('onboarding.model.saving') : st.model ? t('homebase.own.now', { model: st.model.model }) : t('homebase.own.none')}</Note>
        {picked && (
          <form
            onSubmit={(e) => {
              e.preventDefault()
              if (key.trim() && !busy) run(() => call('key', { provider: picked.slug, key }))
            }}
          >
            <Row label={t('homebase.own.keyFor')}>
              <Select aria-label={t('homebase.own.provider')} value={picked.slug} disabled={busy} onChange={(e) => setProvider(e.target.value)}>
                {keyed.map((k) => (
                  <option key={k.slug} value={k.slug}>
                    {k.name}
                  </option>
                ))}
              </Select>
            </Row>
            <div className="st-row">
              <input className="st-field vps-code" type="password" autoComplete="off" spellCheck={false} aria-label={t('onboarding.model.keyLabel', { name: picked.name })} placeholder={t('onboarding.model.keyLabel', { name: picked.name })} value={key} disabled={busy} onChange={(e) => setKey(e.target.value)} />
              <button type="submit" className="st-btn" disabled={busy || !key.trim()}>
                {t('onboarding.model.save')}
              </button>
              {picked.keyUrl && <Btn onClick={() => void window.nisso.openExternal(picked.keyUrl as string)}>{t('onboarding.model.whereKey')}</Btn>}
            </div>
          </form>
        )}
        {device && <ChatGpt disabled={busy} onApproved={() => run(() => call('use', { provider: device }))} provider={device} />}
        <Bad text={error} />
      </Group>
      <VpsClaudeGroup onSignedIn={useClaude}>
        {!onClaude && (
          <Row label={t('homebase.own.useClaude')}>
            <Btn disabled={busy} onClick={useClaude}>
              {t('homebase.own.use')}
            </Btn>
          </Row>
        )}
      </VpsClaudeGroup>
    </>
  )
}

/** ChatGPT's sign-in: a code typed on OpenAI's page; the VPS's engine waits for the approval. */
function ChatGpt({ provider, disabled, onApproved }: { provider: string; disabled: boolean; onApproved: () => void }) {
  const { t } = useT()
  const [code, setCode] = useState<DeviceCodeStart | null>(null)
  const [starting, setStarting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  /** The sign-in on screen; a newer one, or leaving the page, ends the waiting. */
  const turn = useRef(0)
  useEffect(() => () => void turn.current++, [])

  const start = async () => {
    const mine = ++turn.current
    setError(null)
    setStarting(true)
    try {
      const c = await call<DeviceCodeStart>('device', { provider })
      if (mine !== turn.current) return
      setCode(c)
      void window.nisso.openExternal(c.verificationUrl)
      const until = Date.now() + c.expiresIn * 1000
      let st: DeviceCodeStatus = 'pending'
      while (st === 'pending' && Date.now() < until) {
        await new Promise((r) => setTimeout(r, 2_000))
        if (mine !== turn.current) return
        st = (await call<{ status: DeviceCodeStatus }>('poll', { provider, sessionId: c.sessionId })).status
      }
      if (mine !== turn.current) return
      if (st === 'approved') onApproved()
      else setError(t(st === 'pending' || st === 'expired' ? 'onboarding.model.deviceExpired' : 'onboarding.model.deviceFailed'))
    } catch (e) {
      if (mine === turn.current) setError(errorText(e))
    } finally {
      if (mine === turn.current) {
        setCode(null)
        setStarting(false)
      }
    }
  }
  return (
    <>
      <Row label={t('homebase.own.chatgpt')}>
        {starting ? (
          <Btn
            onClick={() => {
              turn.current++
              setCode(null)
              setStarting(false)
            }}
          >
            {t('common.cancel')}
          </Btn>
        ) : (
          <Btn disabled={disabled} onClick={() => void start()}>
            {t('onboarding.model.deviceStart')}
          </Btn>
        )}
      </Row>
      {code && (
        <div className="st-pair">
          <div>
            <p className="st-note">{t('onboarding.model.deviceCodeHint')}</p>
            <p className="st-pair-code" aria-label={t('onboarding.model.deviceCode')}>
              {code.userCode}
            </p>
            <Btn onClick={() => void window.nisso.openExternal(code.verificationUrl)}>{t('onboarding.model.openPage')}</Btn>
            <p className="st-note" role="status">
              {t('onboarding.model.deviceWaiting')}
            </p>
          </div>
        </div>
      )}
      <Bad text={error} />
    </>
  )
}

function Bots({ st, onAdded }: { st: OwnVpsState; onAdded: () => Promise<unknown> }) {
  const { t } = useT()
  const [name, setName] = useState('')
  const [about, setAbout] = useState('')
  const [busy, setBusy] = useState(false)
  const [warn, setWarn] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const off = busy || !st.model
  const add = (input: OwnBotInput, label: string) => {
    setBusy(true)
    setWarn(null)
    setError(null)
    call<{ warnings: string[] }>('bot', input)
      .then(async (r) => {
        if (r.warnings.length) setWarn(t('homebase.own.warn', { name: label, what: r.warnings.join('; ') }))
        setName('')
        setAbout('')
        await onAdded()
      })
      .catch((e) => setError(errorText(e)))
      .finally(() => setBusy(false))
  }
  return (
    <Group title={t('homebase.own.bots')} desc={t('homebase.own.botsDesc')}>
      {st.bots.map((b) => (
        <Row key={b.id} label={b.name} desc={b.about || undefined} meta="✓" metaTone="ok" />
      ))}
      {TEAM_TEMPLATE_IDS.map((id) => (
        <Row key={id} label={t(`onboarding.team.${id}.title`)} desc={t(`onboarding.team.${id}.desc`)}>
          <Btn disabled={off} label={`${t('homebase.own.add')}: ${t(`onboarding.team.${id}.title`)}`} onClick={() => add({ template: id }, t(`onboarding.team.${id}.title`))}>
            {t('homebase.own.add')}
          </Btn>
        </Row>
      ))}
      <form
        className="st-row"
        aria-label={t('homebase.own.ownBot')}
        onSubmit={(e) => {
          e.preventDefault()
          if (!off && name.trim()) add({ name, about }, name)
        }}
      >
        <input className="st-field" aria-label={t('homebase.own.ownBotName')} placeholder={t('homebase.own.ownBotName')} value={name} disabled={busy} onChange={(e) => setName(e.target.value)} />
        <input className="st-field vps-code" aria-label={t('homebase.own.ownBotAbout')} placeholder={t('homebase.own.ownBotAbout')} value={about} disabled={busy} onChange={(e) => setAbout(e.target.value)} />
        <button type="submit" className="st-btn" disabled={off || !name.trim()}>
          {t('homebase.own.add')}
        </button>
      </form>
      {busy && <Note role="status">{t('homebase.own.adding')}</Note>}
      {!st.model && <Note>{t('homebase.own.needModel')}</Note>}
      {warn && <Note role="status">{warn}</Note>}
      <Bad text={error} />
    </Group>
  )
}

/** What a VPS of its own has instead of the shared groups: that it is apart, and its update. */
export function OwnVpsApart() {
  const { t } = useT()
  return (
    <Group title={t('homebase.own.apart')} desc={t('homebase.own.apartDesc')}>
      <VpsUpdateRow />
    </Group>
  )
}
