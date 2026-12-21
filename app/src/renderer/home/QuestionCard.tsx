import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { ArrowUp, Check } from 'lucide-react'
import { questionId, type InboxItem } from '../../shared/inbox'
import { ChatView } from '../chat/ChatView'
import { FieldMic } from '../dictation/MicButton'
import { useT } from '../i18n/I18nProvider'
import { errorText } from '../ui/errorText'
import { Markdown } from '../ui/Markdown'
import { PaneLinks } from '../artifacts/links'
import { useNav } from '../shell/Nav'
import { splitHeadline } from '../../shared/owner-text'
import { QuestionOptions } from './QuestionOptions'

interface Props {
  item: InboxItem
  /** Item title, names the card for a screen reader. */
  title: string
  /** The question's text. */
  question: string
  /** Profile -> bot display name. */
  nameOf: (profile: string) => string
  /** After a decision made with a button. */
  onDone: (sent: string) => void
  /** It is decided or closed, and this says how: what was talked over stays to be read, and the talk can go on. */
  over?: string
  /** True while the card holds what would be lost with it: the conversation, or words that were not sent. */
  onKeep?: (keep: boolean) => void
  /** What belongs to the question's background, shown between the options and the conversation. */
  children?: ReactNode
}

type Talk = { kind: 'loading' } | { kind: 'none'; error?: string; looking?: boolean } | { kind: 'open'; storedId: string; profile: string; started: boolean }

/**
 * A bot's question: a button decides, writing is a conversation. It goes on where the question came from; only the first
 * message starts a new one, if there is none. The bot records what was decided there, which closes the item.
 */
export function QuestionCard({ item, title, question, nameOf, onDone, over, onKeep, children }: Props) {
  const { t } = useT()
  const api = window.nisso
  const isOver = over !== undefined
  const [talk, setTalk] = useState<Talk>(isOver ? { kind: 'none' } : { kind: 'loading' })
  const [attempt, setAttempt] = useState(0)
  // A later question may take the item's key.
  const id = `${item.key} ${questionId(item)}`
  const shown = useRef(id)
  shown.current = id
  const talkRef = useRef(talk)
  talkRef.current = talk
  // The first message is kept here: its field goes when the conversation is found or the question closes.
  const [draft, setDraft] = useState('')
  const draftRef = useRef(draft)
  draftRef.current = draft
  const [busy, setBusy] = useState(false)
  const [unsent, setUnsent] = useState<string | null>(null)
  const sending = useRef(false)
  /** A message says where the conversation is: a look that began before it knows less. */
  const looks = useRef(0)
  const overRef = useRef(isOver)
  overRef.current = isOver
  useEffect(() => {
    if (overRef.current) return
    const look = ++looks.current
    const set = (next: Talk) => look === looks.current && setTalk(next)
    api.inboxTalk(item.key).then(
      (r) => set(r ? { kind: 'open', storedId: r.storedId, profile: r.profile, started: !!draftRef.current } : { kind: 'none' }),
      (e) => set(overRef.current ? { kind: 'none' } : { kind: 'none', error: errorText(e) })
    )
    return () => void looks.current++
  }, [api, item.key, id, attempt])

  const isOpen = talk.kind === 'open'
  const hasDraft = !!draft.trim()
  // The composer has the words now, before they could show twice; not those that are on their way.
  useLayoutEffect(() => {
    if (isOpen && !sending.current) setDraft('')
  }, [isOpen])
  const keep = isOpen || hasDraft
  const onKeepRef = useRef(onKeep)
  onKeepRef.current = onKeep
  useEffect(() => onKeepRef.current?.(keep), [keep])

  const say = async (text: string, attachments?: string[]) => {
    const r = await api.inboxSay(item.key, text, attachments?.length ? attachments : undefined, questionId(item))
    // Another question shows by now: this says nothing about its conversation.
    if (shown.current !== id) return r
    looks.current++
    setTalk((was) => ({ kind: 'open', storedId: r.storedId, profile: r.profile, started: was.kind === 'open' ? was.started : true }))
    return r
  }
  /** From the composer, which has the words back after a failure, if it is still there. */
  const sayInChat = async (text: string, attachments?: string[]) => {
    try {
      return await say(text, attachments)
    } catch (e) {
      if (talkRef.current.kind !== 'open') {
        setDraft((typed) => (typed.trim() ? `${text}\n\n${typed}` : text))
        setUnsent(errorText(e))
      }
      throw e
    }
  }
  const sayFirst = async () => {
    const body = draft.trim()
    if (!body || sending.current) return
    sending.current = true
    looks.current++ // the message says where the conversation is
    setTalk((was) => (was.kind === 'none' ? { ...was, looking: false } : was))
    setBusy(true)
    setUnsent(null)
    try {
      await say(body)
      setDraft('')
    } catch (e) {
      setUnsent(errorText(e))
    } finally {
      sending.current = false
      setBusy(false)
    }
  }
  const lookAgain = () => {
    setTalk({ kind: 'none', looking: true })
    setAttempt((a) => a + 1)
  }

  const nav = useNav()
  const { why, details } = item.ask ?? {}
  // A question asked with the tool is short; a task blocked with a long text shows its headline, and the rest folds away.
  const { head, rest } = item.ask ? { head: question, rest: '' } : splitHeadline(question)
  const long = head.length + head.split('\n').length * LINE > LONG
  const hasTask = !!(item.taskId ?? item.ask?.taskId)
  const name = talk.kind === 'open' ? nameOf(talk.profile) || talk.profile : ''
  return (
    <div className="qc" role="group" aria-label={title}>
      {/* A long one scrolls, so the keyboard has to reach it. */}
      <div className={long ? 'qc-q qc-q-long' : 'qc-q'} {...(long ? { tabIndex: 0, role: 'group', 'aria-label': t('home.thread.question') } : {})}>
        <Markdown>{head}</Markdown>
      </div>
      {rest && (
        <details className="qc-rest">
          <summary>{t('home.question.rest')}</summary>
          <PaneLinks codePaths openFile={nav.openFile}>
            <Markdown>{rest}</Markdown>
          </PaneLinks>
        </details>
      )}
      {(why || details || (hasTask && !isOver)) && (
        <dl className="qc-facts">
          {why && (
            <div>
              <dt>{t('home.question.why')}</dt>
              <dd>{why}</dd>
            </div>
          )}
          {details && (
            <div>
              <dt>{t('home.question.details')}</dt>
              <dd>
                <PaneLinks codePaths openFile={nav.openFile}>
                  <Markdown>{/^https?:/.test(details) ? `<${details}>` : '`' + details + '`'}</Markdown>
                </PaneLinks>
              </dd>
            </div>
          )}
          {hasTask && !isOver && (
            <div>
              <dt>{t('home.question.until')}</dt>
              <dd>{t('home.question.waits')}</dd>
            </div>
          )}
        </dl>
      )}
      {isOver ? (
        <p className="th-closed" role="status">
          <Check size={14} strokeWidth={2} aria-hidden="true" /> {over}
        </p>
      ) : (
        <QuestionOptions key={id} item={item} onDone={(sent) => shown.current === id && onDone(sent)} />
      )}
      {children}
      {talk.kind === 'loading' && !isOver && <p className="muted-line">{t('home.discuss.opening')}</p>}
      {talk.kind === 'none' && !isOver && (
        <div className="qc-first">
          {talk.looking && <p className="muted-line" role="status">{t('home.discuss.opening')}</p>}
          {talk.error && (
            <div className="qc-lost">
              <p className="login-error" role="alert">{t('home.discuss.failed', { message: talk.error })}</p>
              <button type="button" className="btn-outline" disabled={busy} onClick={lookAgain}>
                {t('home.discuss.retry')}
              </button>
            </div>
          )}
          <FirstMessage place={`first:${id}`} text={draft} onText={setDraft} busy={busy} error={unsent} onSend={() => void sayFirst()} />
        </div>
      )}
      {(isOver || isOpen) && hasDraft && (isOver || !busy) && (
        <div className="qc-unsent">
          <p className="muted-line" role="status">{busy ? t('home.question.sending') : t('home.question.unsent')}</p>
          <p className="qc-unsent-text">{draft}</p>
          {unsent && <p className="login-error" role="alert">{unsent}</p>}
        </div>
      )}
      {talk.kind === 'open' && (
        <section className="qc-talk" aria-label={t('home.discuss.titleWith', { name })}>
          <h3 className="qc-with">{t('home.discuss.titleWith', { name })}</h3>
          <div className="qc-chat">
            <ChatView
              storedId={talk.storedId}
              profile={talk.profile}
              displayName={name}
              inPane
              embedded
              autoFocus={talk.started}
              draft={busy ? undefined : draft}
              // Nothing is open any more that a message could be about.
              {...(isOver ? {} : { onSend: sayInChat, placeholder: t('home.question.write') })}
            />
          </div>
        </section>
      )}
    </div>
  )
}

/** In characters: about as much as a phone shows without scrolling, and what a line of its own takes there. */
const LONG = 300
const LINE = 30

interface FirstMessageProps {
  /** What is dictated here belongs to this question. */
  place: string
  text: string
  onText: (text: string) => void
  busy: boolean
  error: string | null
  onSend: () => void
}

/** Writes the first message; the conversation, with its own composer, comes after it. */
function FirstMessage({ place, text, onText, busy, error, onSend }: FirstMessageProps) {
  const { t } = useT()
  return (
    <>
      {error && <p className="login-error ia-error" role="alert">{error}</p>}
      <div className="ia-send-row" data-dictate="">
        <textarea
          className="ia-input ia-textarea"
          aria-label={t('home.question.write')}
          placeholder={t('home.question.write')}
          rows={2}
          value={text}
          readOnly={busy} // disabled would lose the focus
          onChange={(e) => onText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing) return
            e.preventDefault()
            onSend()
          }}
        />
        <FieldMic place={place} />
        <button type="button" className="ia-send" aria-label={t('home.answer.send')} disabled={busy || !text.trim()} onClick={onSend}>
          <ArrowUp size={16} strokeWidth={2} aria-hidden="true" />
        </button>
      </div>
      {busy && <p className="muted-line" role="status">{t('home.question.sending')}</p>}
    </>
  )
}
