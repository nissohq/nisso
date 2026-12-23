import { useEffect, useRef, useState } from 'react'
import type { BrandCard, BrandId, ClaudeStatus, DeviceCodeStart } from '../../../shared/onboarding'
import { useT } from '../../i18n/I18nProvider'
import { ProviderLogo } from '../../lib/providerLogos'
import { isVpsView } from '../../mobile/platform'
import { errorText } from '../../ui/errorText'
import claudeLogo from '../logos/claude.svg?raw'
import openaiLogo from '../logos/openai.svg?raw'
import openrouterLogo from '../logos/openrouter.svg?raw'

/** The full brand logos (icon + wordmark), monochrome parts in currentColor. */
const LOGO: Partial<Record<BrandId, string>> = { claude: claudeLogo, openai: openaiLogo, openrouter: openrouterLogo }
export const BRAND_NAME: Record<BrandId, string> = { claude: 'Claude', openai: 'OpenAI', openrouter: 'OpenRouter', gemini: 'Google Gemini', deepseek: 'DeepSeek', kimi: 'Kimi' }

export type Saved = { provider: string; model: string }
type SetError = (e: string | null) => void

export function BrandLogo({ brand }: { brand: BrandId }) {
  const svg = LOGO[brand]
  if (!svg)
    return (
      <span className="ob-logo is-named" aria-hidden="true">
        <ProviderLogo slug={brand} size={22} />
        {BRAND_NAME[brand]}
      </span>
    )
  // The SVGs are the app's own files (src/renderer/onboarding/logos), not user content.
  return <span className="ob-logo" aria-hidden="true" dangerouslySetInnerHTML={{ __html: svg }} />
}

export function BrandButton({ card, picked, onPick }: { card: BrandCard; picked: boolean; onPick: () => void }) {
  const { t } = useT()
  return (
    <button type="button" className="bc-tpl ob-provider ob-brand" aria-pressed={picked} aria-label={BRAND_NAME[card.brand]} onClick={onPick}>
      <BrandLogo brand={card.brand} />
      <span className="bc-tpl-m">{t(card.subscription ? 'onboarding.model.subOrKey' : 'onboarding.model.keyOnly')}</span>
    </button>
  )
}

/** Opens a page in the browser; a failure never ends a sign-in (the page can be opened again by hand). */
const openUrl = (url: string) =>
  void Promise.resolve()
    .then(() => window.nisso.openExternal(url))
    .catch(() => undefined)

const forBot = (provider: string, profile?: string): [string, string?] => (profile ? [provider, profile] : [provider])

const INSTALL_CMD = 'curl -fsSL https://claude.ai/install.sh | bash'

function CopyLine({ text }: { text: string }) {
  const { t } = useT()
  const [copied, setCopied] = useState(false)
  return (
    <div className="bc-field-row">
      <code className="ob-code">{text}</code>
      <button
        type="button"
        className="bc-side"
        onClick={() =>
          void Promise.resolve()
            .then(() => navigator.clipboard.writeText(text))
            .then(() => setCopied(true))
            .catch(() => undefined)
        }
      >
        {t(copied ? 'onboarding.model.copied' : 'onboarding.model.copy')}
      </button>
    </div>
  )
}

/** Claude Pro/Max through the official `claude` CLI, logged in for the engine only (not the user's own Claude Code). */
export function ClaudeSubscription({ provider, profile, onSaved, setError }: { provider: string; /** Settings › Model on a VPS; without it the main bot's. */ profile?: string; onSaved: (s: Saved) => void; setError: SetError }) {
  const { t } = useT()
  const [status, setStatus] = useState<ClaudeStatus | null>(null)
  const [logging, setLogging] = useState(false)
  const [using, setUsing] = useState(false)
  const [url, setUrl] = useState<string | null>(null)
  const [code, setCode] = useState('')
  const [sent, setSent] = useState(false)
  const [failed, setFailed] = useState(false)
  const cancelled = useRef(false)
  const live = useRef(true)

  const check = () =>
    void Promise.resolve()
      .then(() => window.nisso.onboardingClaudeStatus())
      .then((s) => live.current && setStatus(s))
      .catch((e) => live.current && setError(errorText(e)))

  useEffect(() => {
    live.current = true
    check()
    return () => {
      live.current = false
      void window.nisso.onboardingClaudeLoginCancel?.()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // A server has no browser to open the page in: it opens here, once.
  useEffect(() => {
    if (url && isVpsView()) openUrl(url)
  }, [url])

  // While the browser sign-in runs: the URL it printed, to open it again.
  useEffect(() => {
    if (!logging) return
    const timer = setInterval(() => {
      void Promise.resolve()
        .then(() => window.nisso.onboardingClaudeLoginUrl())
        .then((u) => live.current && setUrl(u))
        .catch(() => undefined)
    }, 1_000)
    return () => clearInterval(timer)
  }, [logging])

  const use = async () => {
    setUsing(true)
    setError(null)
    try {
      onSaved(await window.nisso.onboardingUseSubscription(...forBot(provider, profile)))
    } catch (e) {
      if (live.current) setError(errorText(e))
    } finally {
      if (live.current) setUsing(false)
    }
  }

  const login = async () => {
    setLogging(true)
    setFailed(false)
    setSent(false)
    setCode('')
    cancelled.current = false
    setError(null)
    try {
      const s = await window.nisso.onboardingClaudeLogin()
      if (!live.current) return
      setStatus(s)
      setLogging(false)
      setUrl(null)
      setFailed(!s.loggedIn && !cancelled.current)
      // Signed in: it becomes the model at once, one click less.
      if (s.loggedIn) await use()
    } catch (e) {
      if (live.current) {
        setLogging(false)
        setError(errorText(e))
      }
    }
  }

  const sendCode = async () => {
    if (!code.trim()) return
    setError(null)
    const ok = await Promise.resolve()
      .then(() => window.nisso.onboardingClaudeLoginCode(code))
      .catch(() => false)
    if (!live.current) return
    if (ok) setSent(true)
    else setError(t('onboarding.model.claudeCodeBad'))
  }

  if (!status) return <p className="ob-note" role="status">{t('onboarding.model.claudeChecking')}</p>
  if (!status.installed || status.outdated)
    return (
      <div className="ob-sub">
        <p className="ob-note">{status.installed ? t('onboarding.model.claudeOutdated', { version: status.version ?? '' }) : t('onboarding.model.claudeMissing')}</p>
        <CopyLine text={status.installed ? 'claude update' : INSTALL_CMD} />
        <div className="ob-row">
          <button type="button" className="bc-btn is-sm" onClick={check}>
            {t('onboarding.model.recheck')}
          </button>
        </div>
      </div>
    )
  return (
    <div className="ob-sub">
      {status.loggedIn ? (
        <>
          <p className="ob-ok" role="status">
            {status.plan ? t('onboarding.model.claudeLoggedIn', { plan: status.plan }) : t('onboarding.model.claudeLoggedInNoPlan')}
          </p>
          <div className="ob-row">
            <button type="button" className="bc-btn is-primary is-sm" onClick={() => void use()} disabled={using}>
              {t(using ? 'onboarding.model.saving' : 'onboarding.model.useThis')}
            </button>
          </div>
        </>
      ) : logging ? (
        <>
          <p className="ob-note" role="status">{t(sent ? 'onboarding.model.claudeCodeSent' : 'onboarding.model.claudeWaiting')}</p>
          {sent ? null : (
            <div className="bc-field ob-field">
              <label className="bc-label" htmlFor="ob-claude-code">
                {t('onboarding.model.claudeCodeLabel')}
              </label>
              <div className="bc-field-row">
                <input
                  id="ob-claude-code"
                  className="bc-input is-mono"
                  autoComplete="off"
                  spellCheck={false}
                  value={code}
                  onChange={(e) => setCode(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void sendCode()
                  }}
                />
                <button type="button" className="bc-side" onClick={() => void sendCode()} disabled={!code.trim()}>
                  {t('onboarding.model.claudeCodeSend')}
                </button>
              </div>
            </div>
          )}
          <div className="ob-row">
            {url ? (
              <button type="button" className="bc-btn is-sm" onClick={() => openUrl(url)}>
                {t('onboarding.model.reopen')}
              </button>
            ) : null}
            <button
              type="button"
              className="bc-btn is-link is-sm"
              onClick={() => {
                cancelled.current = true
                void window.nisso.onboardingClaudeLoginCancel()
              }}
            >
              {t('onboarding.model.cancel')}
            </button>
          </div>
        </>
      ) : (
        <>
          {failed ? <p className="ob-note" role="alert">{t('onboarding.model.claudeLoginFailed')}</p> : null}
          <p className="bc-hint">{t('onboarding.model.claudeLoginHint')}</p>
          <div className="ob-row">
            <button type="button" className="bc-btn is-primary is-sm" onClick={() => void login()}>
              {t('onboarding.model.claudeLogin')}
            </button>
          </div>
        </>
      )}
      <p className="bc-hint">{t('onboarding.model.claudeNote')}</p>
    </div>
  )
}

/** ChatGPT through the engine's device-code sign-in: a code to type on OpenAI's page, then the engine sees it. */
export function DeviceSubscription({ provider, profile, onSaved, setError }: { provider: string; profile?: string; onSaved: (s: Saved) => void; setError: SetError }) {
  const { t } = useT()
  const [code, setCode] = useState<DeviceCodeStart | null>(null)
  const [phase, setPhase] = useState<'idle' | 'starting' | 'waiting' | 'expired' | 'failed'>('idle')
  const session = useRef<string | null>(null)
  const live = useRef(true)

  useEffect(() => {
    live.current = true
    return () => {
      live.current = false
      if (session.current) void window.nisso.onboardingDeviceCancel(session.current)
    }
  }, [])

  const start = async () => {
    setPhase('starting')
    setError(null)
    try {
      if (session.current) void window.nisso.onboardingDeviceCancel(session.current)
      const c = await window.nisso.onboardingDeviceStart(provider)
      if (!live.current) return
      session.current = c.sessionId
      setCode(c)
      setPhase('waiting')
      openUrl(c.verificationUrl)
      for (;;) {
        const st = await window.nisso.onboardingDevicePoll(provider, c.sessionId)
        if (!live.current || session.current !== c.sessionId) return
        if (st === 'pending') continue
        session.current = null
        if (st === 'approved') {
          onSaved(await window.nisso.onboardingUseSubscription(...forBot(provider, profile)))
          return
        }
        setPhase(st === 'expired' ? 'expired' : 'failed')
        return
      }
    } catch (e) {
      if (!live.current) return
      session.current = null
      setPhase('failed')
      setError(errorText(e))
    }
  }

  return (
    <div className="ob-sub">
      {phase === 'waiting' && code ? (
        <>
          <p className="ob-note">{t('onboarding.model.deviceCodeHint')}</p>
          <p className="ob-usercode" aria-label={t('onboarding.model.deviceCode')}>
            {code.userCode}
          </p>
          <div className="ob-row">
            <button type="button" className="bc-btn is-sm" onClick={() => openUrl(code.verificationUrl)}>
              {t('onboarding.model.openPage')}
            </button>
            <button type="button" className="bc-btn is-sm" onClick={() => void navigator.clipboard?.writeText(code.userCode).catch(() => undefined)}>
              {t('onboarding.model.copy')}
            </button>
          </div>
          <p className="ob-wait" role="status">{t('onboarding.model.deviceWaiting')}</p>
        </>
      ) : (
        <>
          {phase === 'expired' ? <p className="ob-note">{t('onboarding.model.deviceExpired')}</p> : null}
          {phase === 'failed' ? <p className="ob-note">{t('onboarding.model.deviceFailed')}</p> : null}
          <div className="ob-row">
            <button type="button" className="bc-btn is-primary is-sm" onClick={() => void start()} disabled={phase === 'starting'}>
              {t(phase === 'expired' || phase === 'failed' ? 'onboarding.model.deviceNew' : 'onboarding.model.deviceStart')}
            </button>
          </div>
        </>
      )}
    </div>
  )
}
