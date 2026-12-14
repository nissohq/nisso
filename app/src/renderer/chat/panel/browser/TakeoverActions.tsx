// The inbox "Take over" item's answer row: Take over (an explicit hold at once, then the Browser tab opens),
// Skip, Open. Desktop only: the phone has no Browser tab.
import { useState } from 'react'
import type { InboxItem } from '../../../../shared/inbox'
import { isMobile } from '../../../mobile/platform'
import { useNav } from '../../../shell/Nav'
import { errorText } from '../../../ui/errorText'
import { openInfoTab } from '../infoTab'
import { useT } from '../../../i18n/I18nProvider'

/** Open the conversation, then its Browser tab (the chat mounts first). */
export function useOpenBrowser(): (profile: string, sessionId?: string) => void {
  const nav = useNav()
  return (profile, sessionId) => {
    if (!sessionId) return
    nav.openSession(sessionId, profile)
    // Queued until the conversation's panel listens (a slow mount included).
    openInfoTab(`${profile}:${sessionId}`, 'browser')
  }
}

export function TakeoverActions({ item, compact }: { item: InboxItem; compact?: boolean }) {
  const { t: tr } = useT()
  const open = useOpenBrowser()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const t = item.takeover
  if (!t || isMobile()) return null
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
  const session = t.sessionId ?? item.sessionId
  return (
    <div className="ia-actions" onClick={(e) => e.stopPropagation()}>
      <button
        type="button"
        className="btn"
        disabled={busy}
        onClick={() =>
          void run(async () => {
            await window.nisso.browserHold(t.profile, true)
            open(t.profile, session)
          })
        }
      >
        {tr('browser.takeOverNow')}
      </button>
      <button type="button" className="btn-outline" disabled={busy} onClick={() => void run(() => window.nisso.browserTakeoverAnswer(t.id, 'skipped'))}>
        {tr('bots.wizard.skip')}
      </button>
      {session && !compact && (
        <button type="button" className="btn-ghost" onClick={() => open(t.profile, session)}>
          {tr('home.detail.open')}
        </button>
      )}
      {error && (
        <span className="login-error ia-error" role="alert">
          {error}
        </span>
      )}
    </div>
  )
}
