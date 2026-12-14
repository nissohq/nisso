import { useState } from 'react'
import type { ToolAnswer, ToolQuestion } from '../../shared/sharing-guest'
import { useT } from '../i18n/I18nProvider'
import { useNav } from '../shell/Nav'
import { errorText } from '../ui/errorText'
import { Pill } from './parts'
import { useToolQuestions } from './useGuest'

/** So much of the arguments is shown at first; the rest on request. Never as HTML, never a link. */
const SHORT = 1000
/** Not even on request: a host may send up to 100 000 characters. */
const LONG = 20_000

/** The arguments as plain text, cut with "…" when longer than `max`. */
export function argsText(args: unknown, max: number): string {
  let text: string
  try {
    text = typeof args === 'string' ? args : (JSON.stringify(args, null, 2) ?? String(args))
  } catch {
    text = String(args)
  }
  return text.length > max ? `${text.slice(0, max)}…` : text
}

/** 17: a lent bot wants to run a tool of the guest's own MCP server. `onOpen`: in the stack, opens its conversation. */
export function GuestToolCard({ q, onOpen }: { q: ToolQuestion; onOpen?: () => void }) {
  const { t } = useT()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [all, setAll] = useState(false)
  const title = t('guest.tool.wants', { bot: q.botName || t('guest.someBot'), server: q.server, tool: q.tool })
  const short = argsText(q.args, SHORT)
  const cut = short !== argsText(q.args, LONG)
  const text = all ? argsText(q.args, LONG) : short
  const answer = (a: ToolAnswer): void => {
    setBusy(true)
    setError(null)
    // The card goes when the main process says it was answered (guestToolDone).
    Promise.resolve()
      .then(() => window.nisso.guestAnswerTool(q.id, a))
      .catch((e: unknown) => setError(errorText(e)))
      .finally(() => setBusy(false))
  }
  return (
    <div className="gs-tool" role="group" aria-label={title}>
      <div className="gs-tool-head">
        <span className="gs-tool-title">{title}</span>
        {q.readOnly && <Pill tone="dim">{t('guest.tool.readOnly')}</Pill>}
      </div>
      {onOpen && <span className="gs-tool-where">{t('guest.runsAt', { host: q.hostName || t('guest.someHost') })}</span>}
      <span className="gs-tool-label">{t('guest.tool.args')}</span>
      <pre className="gs-tool-args">{text}</pre>
      {!all && cut && (
        <button type="button" className="btn-ghost gs-tool-more" onClick={() => setAll(true)}>
          {t('guest.tool.more')}
        </button>
      )}
      {error && (
        <p className="gs-bad" role="alert">
          {error}
        </p>
      )}
      <div className="gs-tool-actions">
        <button type="button" className="st-btn gs-primary" disabled={busy} onClick={() => answer('once')}>
          {t('guest.tool.once')}
        </button>
        <button type="button" className="st-btn" disabled={busy} onClick={() => answer('refuse')}>
          {t('guest.tool.refuse')}
        </button>
        <button type="button" className="st-btn" disabled={busy} onClick={() => answer('always')}>
          {t('guest.tool.always', { tool: q.tool })}
        </button>
        {onOpen && (
          <button type="button" className="st-btn" onClick={onOpen}>
            {t('guest.tool.open')}
          </button>
        )}
      </div>
      <span className="gs-tool-note">{t('guest.tool.alwaysNote', { bot: q.botName || t('guest.someBot') })}</span>
    </div>
  )
}

/**
 * Ruling R14: a question is answered wherever the guest is. Those of a conversation on screen are shown there; the
 * rest wait here, in a corner of the window.
 */
export function GuestToolStack() {
  const { t } = useT()
  const nav = useNav()
  const { list, shown } = useToolQuestions()
  const waiting = list.filter((q) => !shown.has(q.session))
  if (!waiting.length) return null
  return (
    <section className="gs-tool-stack" aria-label={t('guest.tool.stack')}>
      {waiting.map((q) => (
        <GuestToolCard key={q.id} q={q} onOpen={() => nav.openSession(q.session, q.bot)} />
      ))}
    </section>
  )
}
