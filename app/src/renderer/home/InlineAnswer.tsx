import { useEffect, useRef, useState, type ReactNode } from 'react'
import { ArrowUp } from 'lucide-react'
import { SECRET_METHODS } from '../../shared/chat'
import { actionsForItem, canCloseWithoutAnswer, isQuestion, isTodo, seenQuestion, type InboxItem } from '../../shared/inbox'
import { normalizeSignal } from '../../shared/signals'
import { VaultKeyDialog } from '../manage/VaultKeyDialog'
import { addRequestedKey } from '../manage/vaultRequest'
import { FieldMic, WithMic } from '../dictation/MicButton'
import { useBots } from '../hooks/useBotNames'
import { useT } from '../i18n/I18nProvider'
import { isMobile } from '../mobile/platform'
import { errorText } from '../ui/errorText'
import { useArmed } from '../ui/useArmed'
import { OptionRows } from './OptionRows'
import { QuestionOptions } from './QuestionOptions'
import { AskedParts, useSeen } from '../chat/requests/AskedParts'
import { TakeoverActions } from '../chat/panel/browser/TakeoverActions'

export { OptionRows } from './OptionRows'

type Mode = null | 'changes' | 'release' | 'close'

const CHOICES: readonly { choice: string; labelKey: string; primary?: boolean }[] = [
  { choice: 'once', labelKey: 'home.answer.once', primary: true },
  { choice: 'always', labelKey: 'home.answer.always' },
  { choice: 'deny', labelKey: 'home.answer.reject' }
]
/** For a guest nothing that lasts, whatever the request offers. */
const GUEST_CHOICES: typeof CHOICES = [
  { choice: 'once', labelKey: 'sharing.card.once', primary: true },
  { choice: 'deny', labelKey: 'sharing.card.no' }
]

/** The answer area of a inbox item: what the user can do right on the card, per kind (spec 2.3). */
export function InlineAnswer({
  item,
  compact,
  hideClose,
  onDone,
  onOpen
}: {
  item: InboxItem
  compact?: boolean
  /** The page header's ⋯ menu carries "Close without answering" instead. */
  hideClose?: boolean
  onDone?: (sent: string) => void
  onOpen?: () => void
}) {
  const api = window.nisso
  const { t } = useT()
  const mobile = isMobile()
  const bots = useBots()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [mode, setMode] = useState<Mode>(null)
  /** The question that the owner is asked about closing: a later one under the same key is asked about again. */
  const [closing, setClosing] = useState<string>()
  const [text, setText] = useState('')
  // Optional note to the bot on Approve / Deny (detail view only).
  const [note, setNote] = useState('')
  const [picked, setPicked] = useState<Record<string, string[]>>({})
  const [free, setFree] = useState<Record<string, string>>({})
  const [vaultOpen, setVaultOpen] = useState(false)
  // A guest's request may open where something was just answered: the second half of a double click must not allow it.
  const armed = useArmed(item.guest ? item.key : undefined) || !item.guest
  const { seen, parts } = useSeen(item.requestId, item.request?.asked)

  // It takes the focus, so that the keys move it.
  const readRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (item.guest && !compact && !mobile && !document.activeElement?.matches('input, textarea, [contenteditable]')) readRef.current?.focus({ preventScroll: true })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [item.key])

  if (item.closed) return null
  if (item.kind === 'takeover') return <TakeoverActions item={item} compact={compact} />
  // The engine-down item has its own buttons in the detail (EngineActions).
  if (item.kind === 'engine') return null
  // Answered where the number is (GuestJoin).
  if (item.kind === 'guest-join') return null
  const actions = actionsForItem(item)
  const btn = (primary = false) => (mobile ? (primary ? 'm-btn m-btn-primary' : 'm-btn') : primary ? 'btn' : 'btn-outline')
  const ghost = mobile ? 'm-btn' : 'btn-ghost'
  /** What is dictated belongs to this question, not to the next one under the same key. */
  const field = (name: string) => `answer:${item.key}:${item.requestId ?? item.ask?.askId ?? item.at}:${name}`

  const run = async (fn: () => Promise<void>, sent: string) => {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      await fn()
      setMode(null)
      setText('')
      setNote('')
      onDone?.(sent)
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }

  const isChat = item.kind === 'chat-approval'
  const secret = isChat && (!item.request || !item.requestId || SECRET_METHODS.has(item.request.method))

  let body: ReactNode = null
  if (item.kind === 'cronMissed') {
    // Spec 2026-12-18 decision 3: nothing runs without the owner's tap.
    body = (
      <div className="ia-actions">
        <button type="button" className={btn(true)} disabled={busy} onClick={() => void run(() => api.inboxRunHere(item.key), t('home.answer.ranHere'))}>
          {t('home.answer.runHere')}
        </button>
        <button type="button" className={btn()} disabled={busy} onClick={() => void run(() => api.inboxMoveHere(item.key), t('home.answer.movedHere'))}>
          {t('home.answer.moveHere')}
        </button>
      </div>
    )
  } else if (secret) {
    body = mobile ? (
      <p className="ia-note">{t('home.answer.openOnComputer')}</p>
    ) : (
      <div className="ia-actions">
        <button type="button" className={btn(true)} onClick={() => onOpen?.()}>
          {t('home.answer.openInChat')}
        </button>
      </div>
    )
  } else if (isChat && item.request?.method === 'approval' && item.requestId) {
    const offered = item.request.choices?.length ? item.request.choices : null
    const rid = item.requestId
    const { asked, cut, hidden, refuseOnly } = item.request
    const buttons = (
      <div className="ia-actions">
        {(item.guest ? GUEST_CHOICES : CHOICES).filter((c) => (!offered || offered.includes(c.choice)) && !(cut && c.choice !== 'deny')).map((c) => (
          <button key={c.choice} type="button" className={btn(!!c.primary)} disabled={busy || (c.choice !== 'deny' && (!armed || (!!asked && !seen)))} onClick={() => void run(() => api.chatRespond(rid, { choice: c.choice }), t('home.answer.sent'))}>
            {t(c.labelKey)}
          </button>
        ))}
        {cut && (
          <button type="button" className={btn(true)} onClick={() => onOpen?.()}>
            {t('home.answer.openInChat')}
          </button>
        )}
      </div>
    )
    body = asked ? (
      <div className="ia-form ia-read" ref={readRef} tabIndex={0} role="group" aria-label={item.guest ? t('sharing.card.behalf', { guest: item.guest.name }) : undefined}>
        <AskedParts parts={asked} hidden={hidden} refuseOnly={refuseOnly} {...parts} />
        {cut && !hidden && !refuseOnly && <p className="ia-note">{t('home.answer.cut')}</p>}
        {!cut && !seen && offered?.includes('once') && <p className="ia-note" role="status">{t('chat.asked.seeAll')}</p>}
        {buttons}
      </div>
    ) : (
      buttons
    )
  } else if (isChat && item.request?.method === 'clarify' && item.requestId) {
    const qs = item.request.questions ?? []
    const rid = item.requestId
    const valueOf = (id: string) => (free[id] ?? '').trim() || (picked[id] ?? []).join(', ')
    const complete = qs.length > 0 && qs.every((q) => valueOf(q.id))
    body = (
      <div className="ia-form">
        {qs.map((q) => (
          <div key={q.id} className="ia-question">
            <p className="ia-q">{q.question}</p>
            {q.options && q.options.length > 0 && (
              <OptionRows
                hotkeys={!compact && qs[0]?.id === q.id}
                options={q.options}
                multi={q.multiSelect}
                value={picked[q.id] ?? []}
                disabled={busy}
                onChange={(v) => {
                  setPicked((p) => ({ ...p, [q.id]: v }))
                  setFree((f) => ({ ...f, [q.id]: '' }))
                }}
              />
            )}
            <WithMic place={field(q.id)}>
              <input
                className="ia-input"
                aria-label={q.options?.length ? t('home.answer.ownAnswerTo', { question: q.question }) : q.question}
                placeholder={t('home.answer.writeOwn')}
                value={free[q.id] ?? ''}
                disabled={busy}
                onChange={(e) => setFree((f) => ({ ...f, [q.id]: e.target.value }))}
              />
            </WithMic>
          </div>
        ))}
        <div className="ia-actions ia-actions-end">
          <button
            type="button"
            className="ia-send"
            aria-label={t('home.answer.send')}
            disabled={busy || !complete}
            onClick={() => {
              const answers: Record<string, string> = {}
              for (const q of qs) answers[q.id] = valueOf(q.id)
              void run(() => api.chatRespond(rid, { answers, outcome: 'submitted' }), t('home.answer.sent'))
            }}
          >
            <ArrowUp size={16} strokeWidth={2} aria-hidden="true" />
          </button>
        </div>
      </div>
    )
  } else if (isQuestion(item)) {
    // In the detail the question's card has the options and the conversation (QuestionCard).
    body = compact && (
      <div className="ia-form">
        <QuestionOptions key={item.ask?.askId ?? item.at} item={item} compact onDone={onDone} />
        <div className="ia-actions">
          <button type="button" className={btn()} onClick={() => onOpen?.()}>
            {t('home.detail.open')}
          </button>
        </div>
      </div>
    )
  } else if (item.kind === 'blocked') {
    const signal = normalizeSignal(item.signal)
    body = (
      <div className="ia-form">
        <div className={compact ? 'ia-line' : 'ia-form'}>
          {compact ? (
            <WithMic place={field('reply')}>
              <input
                className="ia-input"
                aria-label={t('home.answer.replyContinue')}
                placeholder={t('home.answer.replyContinue')}
                value={text}
                disabled={busy}
                onChange={(e) => setText(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && text.trim() && void run(() => api.inboxAnswerBlocked(item.key, text.trim()), t('home.answer.sent'))}
              />
            </WithMic>
          ) : (
            <div className="ia-send-row" data-dictate="">
              <textarea
                className="ia-input ia-textarea"
                aria-label={t('home.answer.replyContinue')}
                placeholder={t('home.answer.replyContinue')}
                rows={3}
                value={text}
                disabled={busy}
                onChange={(e) => setText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && text.trim() && !busy) {
                    e.preventDefault()
                    void run(() => api.inboxAnswerBlocked(item.key, text.trim()), t('home.answer.sent'))
                  }
                }}
              />
              <FieldMic place={field('reply')} />
              <button type="button" className="ia-send" aria-label={t('home.answer.sendContinue')} disabled={busy || !text.trim()} onClick={() => void run(() => api.inboxAnswerBlocked(item.key, text.trim()), t('home.answer.sent'))}>
                <ArrowUp size={16} strokeWidth={2} aria-hidden="true" />
              </button>
            </div>
          )}
          <div className="ia-actions">
            {compact && (
              <button type="button" className={btn(true)} disabled={busy || !text.trim()} onClick={() => void run(() => api.inboxAnswerBlocked(item.key, text.trim()), t('home.answer.sent'))}>
                {t('home.answer.sendLabel')}
              </button>
            )}
            {!compact && actions.includes('reject') && (
              <button type="button" className={ghost} disabled={busy} onClick={() => void run(() => api.inboxReject(item.key, text.trim()), t('home.answer.rejected'))}>
                {t('home.answer.reject')}
              </button>
            )}
          </div>
        </div>
        {signal?.type === 'vault-key' && !mobile && (
          <div className="ia-actions">
            <button type="button" className={btn()} disabled={busy} onClick={() => setVaultOpen(true)}>
              {t('home.answer.addToVault')}
            </button>
          </div>
        )}
        {vaultOpen && signal?.type === 'vault-key' && (
          <VaultKeyDialog
            mode="new"
            initial={{ origin: signal.origin }}
            onSubmit={async (v) => {
              await addRequestedKey(item, v, bots.map((b) => b.name))
              setVaultOpen(false)
              onDone?.(t('home.answer.sent'))
            }}
            onClose={() => setVaultOpen(false)}
          />
        )}
      </div>
    )
  } else if (item.kind === 'approval' || item.kind === 'stuck' || (item.kind === 'failed' && item.taskId)) {
    const label = item.kind === 'failed' ? t('home.answer.retryWithNote') : t('home.answer.needsChanges')
    const send = () => run(() => api.requestChanges(item.key, text.trim()), t('home.answer.sent'))
    body = (
      <div className="ia-form">
        {!compact && item.kind === 'approval' && (
          <WithMic place={field('note')}>
            <textarea className="ia-input ia-textarea" aria-label={t('home.answer.noteToBot')} placeholder={t('home.answer.noteToBotOptional')} rows={2} value={note} disabled={busy} onChange={(e) => setNote(e.target.value)} />
          </WithMic>
        )}
        <div className="ia-actions">
          {item.kind === 'stuck' && item.taskId && (
            <button type="button" className={btn(true)} disabled={busy} onClick={() => void run(() => api.inboxRestartStuck(item.key), t('home.answer.restarted'))}>
              {t('home.answer.restart')}
            </button>
          )}
          {item.kind === 'approval' && (
            <button type="button" className={btn(true)} disabled={busy} onClick={() => void run(() => api.approve(item.key, note.trim() || undefined), t('home.answer.approved'))}>
              {t('home.answer.approve')}
            </button>
          )}
          {actions.includes('changes') && (
            <button type="button" className={btn()} disabled={busy} aria-expanded={mode === 'changes'} onClick={() => setMode(mode === 'changes' ? null : 'changes')}>
              {label}
            </button>
          )}
          {item.kind === 'approval' && actions.includes('reject') && (
            <button type="button" className={ghost} disabled={busy} onClick={() => void run(() => api.inboxReject(item.key, note.trim() || text.trim()), t('home.answer.rejected'))}>
              {t('home.answer.reject')}
            </button>
          )}
          {item.kind === 'stuck' && item.taskId && (
            <button type="button" className={ghost} disabled={busy} onClick={() => setMode(mode === 'release' ? null : 'release')}>
              {t('home.answer.release')}
            </button>
          )}
        </div>
        {mode === 'changes' && compact && (
          <WithMic place={field('changes')}>
            <input
              className="ia-input"
              aria-label={t('home.answer.changesText')}
              placeholder={item.kind === 'failed' ? t('home.answer.tryDifferently') : t('home.answer.whatToFix')}
              value={text}
              disabled={busy}
              autoFocus
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && text.trim() && void send()}
            />
          </WithMic>
        )}
        {mode === 'changes' && !compact && (
          <>
            <WithMic place={field('changes')}>
              <textarea
                className="ia-input ia-textarea"
                aria-label={t('home.answer.changesText')}
                placeholder={item.kind === 'failed' ? t('home.answer.tryDifferently') : t('home.answer.whatToFix')}
                rows={3}
                value={text}
                disabled={busy}
                autoFocus
                onChange={(e) => setText(e.target.value)}
              />
            </WithMic>
            <div className="ia-actions">
              <button type="button" className={btn(true)} disabled={busy || !text.trim()} onClick={() => void send()}>
                {t('home.answer.sendLabel')}
              </button>
            </div>
          </>
        )}
        {mode === 'release' && (
          <Confirm text={t('home.answer.confirmRelease')} yes={t('home.answer.confirmReleaseYes')} busy={busy} onYes={() => void run(() => api.inboxReleaseStuck(item.key), t('home.answer.released'))} onNo={() => setMode(null)} />
        )}
      </div>
    )
  } else if (isTodo(item) && actions.includes('read')) {
    body = (
      <div className="ia-actions">
        <button type="button" className={btn(true)} disabled={busy} onClick={() => void run(() => api.markRead(item.key), t('home.answer.done'))}>
          {t('home.answer.done')}
        </button>
      </div>
    )
  }

  const question = seenQuestion(item)
  const isClosing = mode === 'close' && closing === question
  const closable = !hideClose && !item.guest && canCloseWithoutAnswer(item) && actions.includes('close')
  return (
    <div className={compact ? 'ia ia-compact' : 'ia'} onClick={(e) => e.stopPropagation()}>
      {body}
      {closable && !isClosing && (
        <button type="button" className="ia-link" disabled={busy} onClick={() => (setMode('close'), setClosing(question))}>
          {t('home.answer.closeNoAnswer')}
        </button>
      )}
      {closable && isClosing && (
        <Confirm text={t('home.answer.confirmClose')} yes={t('home.answer.confirmCloseYes')} busy={busy} onYes={() => void run(() => api.inboxCloseNoAnswer(item.key, question), t('home.answer.closed'))} onNo={() => setMode(null)} />
      )}
      {error && (
        <p className="login-error ia-error" role="alert">
          {error}
        </p>
      )}
    </div>
  )
}

function Confirm({ text, yes, busy, onYes, onNo }: { text: string; yes: string; busy: boolean; onYes: () => void; onNo: () => void }) {
  const { t } = useT()
  return (
    <div className="ia-confirm" role="group" aria-label={t('home.answer.confirmGroup')}>
      <span>{text}</span>
      <button type="button" className={isMobile() ? 'm-btn' : 'btn-outline'} disabled={busy} onClick={onYes}>
        {yes}
      </button>
      <button type="button" className="ia-link" onClick={onNo}>
        {t('common.cancel')}
      </button>
    </div>
  )
}
