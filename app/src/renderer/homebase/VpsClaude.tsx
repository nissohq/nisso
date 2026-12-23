import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { ClaudeStatus } from '../../shared/onboarding'
import { useT } from '../i18n/I18nProvider'
import { Btn, Group, Note, Row } from '../settings/ui'
import { errorText } from '../ui/errorText'

/** The VPS's own Claude sign-in: one press installs what is missing there and opens the page in this Mac's browser. */
export function VpsClaudeGroup({ onSignedIn, children }: { onSignedIn?: () => void; children?: ReactNode } = {}) {
  const { t } = useT()
  const [st, setSt] = useState<ClaudeStatus | null>(null)
  const [logging, setLogging] = useState(false)
  const [code, setCode] = useState('')
  const [sent, setSent] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const live = useRef(true)
  const cancelled = useRef(false)

  const check = () => {
    setError(null)
    void Promise.resolve()
      .then(() => window.nisso.homebaseVpsClaudeStatus())
      .then((s) => live.current && setSt(s))
      .catch((e) => live.current && setError(errorText(e)))
  }
  useEffect(() => {
    live.current = true
    check()
    return () => {
      live.current = false
    }
  }, [])

  const login = () => {
    setLogging(true)
    setSent(false)
    setCode('')
    setError(null)
    cancelled.current = false
    void Promise.resolve()
      .then(() => window.nisso.homebaseVpsClaudeLogin())
      .then((s) => {
        if (!live.current) return
        setSt(s)
        if (s.loggedIn) onSignedIn?.()
        if (!s.loggedIn && !cancelled.current) setError(t('onboarding.model.claudeLoginFailed'))
      })
      .catch((e) => live.current && !cancelled.current && setError(errorText(e)))
      .finally(() => live.current && setLogging(false))
  }
  const send = () => {
    setError(null)
    void Promise.resolve()
      .then(() => window.nisso.homebaseVpsClaudeCode(code))
      .catch(() => false)
      .then((ok) => {
        if (!live.current) return
        if (ok) setSent(true)
        else setError(t('onboarding.model.claudeCodeBad'))
      })
  }

  return (
    <Group title={t('homebase.claude.title')} desc={t('homebase.claude.desc')}>
      <Row
        label={st?.loggedIn ? (st.plan ? t('onboarding.model.claudeLoggedIn', { plan: st.plan }) : t('onboarding.model.claudeLoggedInNoPlan')) : t('homebase.claude.signIn')}
        desc={st?.loggedIn ? undefined : t('homebase.claude.signInDesc')}
        meta={!st && !error ? t('machines.status.checking') : st?.loggedIn ? '✓' : undefined}
        metaTone={st?.loggedIn ? 'ok' : 'dim'}
      >
        {st && !st.loggedIn && !logging && <Btn onClick={login}>{t('onboarding.model.claudeLogin')}</Btn>}
        {!st && error && <Btn onClick={check}>{t('homebase.claude.again')}</Btn>}
        {logging && (
          <Btn
            onClick={() => {
              cancelled.current = true
              void window.nisso.homebaseVpsClaudeCancel()
            }}
          >
            {t('common.cancel')}
          </Btn>
        )}
      </Row>
      {logging && (
        <>
          <Note role="status">{t(sent ? 'onboarding.model.claudeCodeSent' : 'homebase.claude.waiting')}</Note>
          {!sent && (
            <form
              className="st-row"
              onSubmit={(e) => {
                e.preventDefault()
                if (code.trim()) send()
              }}
            >
              <input className="st-field vps-code" aria-label={t('homebase.claude.code')} placeholder={t('homebase.claude.code')} autoComplete="off" spellCheck={false} value={code} onChange={(e) => setCode(e.target.value)} />
              <button type="submit" className="st-btn" disabled={!code.trim()}>
                {t('onboarding.model.claudeCodeSend')}
              </button>
              <Btn onClick={() => void window.nisso.homebaseVpsClaudeOpen()}>{t('onboarding.model.reopen')}</Btn>
            </form>
          )}
        </>
      )}
      {st?.loggedIn && children}
      {error && (
        <Note tone="bad" role="alert">
          {error}
        </Note>
      )}
    </Group>
  )
}
