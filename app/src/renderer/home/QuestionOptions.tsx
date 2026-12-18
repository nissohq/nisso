import { useRef, useState } from 'react'
import { useT } from '../i18n/I18nProvider'
import { isMobile } from '../mobile/platform'
import { questionId, type InboxItem } from '../../shared/inbox'
import { errorText } from '../ui/errorText'
import { OptionRows } from './OptionRows'

/** The second half of a double click comes within this. */
const DOUBLE_MS = 700
/** A longer label does not read as a button. */
const MAX_BUTTON = 40
/** The last decision made here: another question may take its place under the pointer. */
const last = { askId: '', at: -Infinity }

/** The ready answers of a question, the recommended one first. A press on one is the decision; more than one are ticked, then sent. */
export function QuestionOptions({ item, compact, onDone }: { item: InboxItem; compact?: boolean; onDone?: (sent: string) => void }) {
  const { t } = useT()
  const [busy, setBusy] = useState(false)
  const [decided, setDecided] = useState(false)
  const [picked, setPicked] = useState<string[]>([])
  const [error, setError] = useState<string | null>(null)
  // The state alone would let a second click of the same moment through.
  const sending = useRef(false)
  const { ask } = item
  if (!ask?.options?.length || decided) return null
  const options = [...ask.options].sort((a, b) => Number(!!b.recommended) - Number(!!a.recommended))

  const decide = async (answer: string) => {
    if (sending.current || (last.askId !== ask.askId && performance.now() - last.at < DOUBLE_MS)) return
    sending.current = true
    Object.assign(last, { askId: ask.askId, at: performance.now() })
    setBusy(true)
    setError(null)
    try {
      await window.nisso.inboxAnswerAsk(item.key, answer, questionId(item))
      setDecided(true)
      onDone?.(t('home.answer.sent'))
    } catch (e) {
      setError(errorText(e))
      sending.current = false
    } finally {
      setBusy(false)
    }
  }

  const btn = (primary: boolean) => (isMobile() ? (primary ? 'm-btn m-btn-primary' : 'm-btn') : primary ? 'btn' : 'btn-outline')
  const asRows = options.some((o) => o.description || o.label.length > MAX_BUTTON)
  return (
    <div className="qo" role="group" aria-label={t('home.question.options')} aria-busy={busy}>
      {ask.multiSelect ? (
        <>
          <OptionRows multi hotkeys={!compact} options={options} value={picked} disabled={busy} onChange={setPicked} />
          <div className="ia-actions">
            <button
              type="button"
              className={btn(true)}
              disabled={busy || !picked.length}
              onClick={() => void decide(options.flatMap((o) => (picked.includes(o.label) ? [o.label] : [])).join(', '))}
            >
              {t('home.answer.sendLabel')}
            </button>
          </div>
        </>
      ) : asRows ? (
        <div className="ia-options">
          {options.map((o) => (
            <button key={o.label} type="button" className="ia-option" disabled={busy} onClick={() => void decide(o.label)}>
              <span className="ia-option-main">
                <span className="ia-option-label">
                  {o.label}
                  {o.recommended && <span className="ia-pill">{t('home.option.recommended')}</span>}
                </span>
                {o.description && <span className="ia-option-desc">{o.description}</span>}
              </span>
            </button>
          ))}
        </div>
      ) : (
        <div className="ia-actions">
          {options.map((o) => (
            <button key={o.label} type="button" className={btn(!!o.recommended)} disabled={busy} onClick={() => void decide(o.label)}>
              {o.recommended ? t('inbox.recommended', { label: o.label }) : o.label}
            </button>
          ))}
        </div>
      )}
      {error && <p className="login-error ia-error" role="alert">{error}</p>}
    </div>
  )
}
