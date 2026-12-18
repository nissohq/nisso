// The in-chat "Take over" card (BrowserPanel.dc.html, the chat column): a bot's pending request_takeover in the very
// conversation it came from. Take over takes the browser at once and opens the Browser tab; Skip answers `skipped`.
// Hidden once the owner holds the browser explicitly (the tab's green frame takes over), and on the phone.
import { Hand } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { BrowserState } from '../../../../shared/browser'
import { isMobile } from '../../../mobile/platform'
import { errorText } from '../../../ui/errorText'
import { openInfoTab } from '../infoTab'
import { asking, kindText, waitsFor } from './model'
import { useT } from '../../../i18n/I18nProvider'

interface Props {
  profile: string
  sessionId: string | null
  infoKey: string | null
  bot: string
  /** This window has no Browser tab: opens the conversation where there is one, and the owner takes over there. */
  onElsewhere?: () => void
}

export function TakeoverCard({ profile, sessionId, infoKey, bot, onElsewhere }: Props) {
  const { t } = useT()
  const [state, setState] = useState<BrowserState | null>(null)
  const [now, setNow] = useState(Date.now)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const mobile = isMobile()
  useEffect(() => {
    if (mobile || !sessionId) return
    let live = true
    const api = window.nisso
    api.browserState?.(profile).then((s) => live && setState(s), () => {})
    const off = api.onBrowserChanged?.((s) => live && s.profile === profile && setState(s))
    return () => {
      live = false
      off?.()
    }
  }, [profile, sessionId, mobile])
  const ask = state ? asking(state) : undefined
  const mine = !!ask && !!sessionId && ask.sessionId === sessionId
  useEffect(() => {
    if (!mine) return
    const timer = setInterval(() => setNow(Date.now()), 30_000)
    return () => clearInterval(timer)
  }, [mine])
  if (!mine || !ask) return null
  const run = async (fn: () => Promise<unknown>) => {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      await fn()
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="vda-card" role="group" aria-label={t('browser.card.title', { kind: kindText(ask.kind) })}>
      <span className="vda-head">
        <span className="vda-icon" aria-hidden>
          <Hand size={14} strokeWidth={1.8} />
        </span>
        <span className="vda-titles">
          <b>{t('browser.card.title', { kind: kindText(ask.kind) })}</b>
          <span>{[ask.site, waitsFor(ask.expiresAt, now, true)].filter(Boolean).join(' · ')}</span>
        </span>
      </span>
      <span className="vda-text">
        {ask.instruction.trim()} {t('browser.card.note', { bot })}
      </span>
      <span className="vda-acts">
        <button
          type="button"
          className="vda-btn vda-btn-primary"
          disabled={busy}
          onClick={() =>
            onElsewhere ? onElsewhere() : void run(async () => {
              await window.nisso.browserHold(profile, true)
              if (infoKey) openInfoTab(infoKey, 'browser')
            })
          }
        >
          {t(onElsewhere ? 'edge.openInApp' : 'browser.takeOverNow')}
        </button>
        <button type="button" className="vda-btn" disabled={busy} onClick={() => void run(() => window.nisso.browserTakeoverAnswer(ask.id, 'skipped'))}>
          {t('bots.wizard.skip')}
        </button>
      </span>
      {error && (
        <span className="vda-error" role="alert">
          {error}
        </span>
      )}
    </div>
  )
}
