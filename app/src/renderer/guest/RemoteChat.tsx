import { AssistantRuntimeProvider, ComposerPrimitive, ThreadPrimitive, useExternalStoreRuntime, type AppendMessage } from '@assistant-ui/react'
import { Square } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { ChatViewProps } from '../chat/ChatView'
import { AttachButton, AttachChips } from '../chat/ComposerAttach'
import { ChatContext, type ChatContextValue } from '../chat/context'
import { attachmentName, toThreadMessageLike } from '../chat/model'
import { StrangerTexts, StrangerTextsContext } from '../chat/parts/strangerGate'
import { ClarifyCard } from '../chat/requests/ClarifyCard'
import { useAttachments, type Attachment } from '../chat/shelf'
import { ChatBotPicker } from '../chat/StartComposer'
import { ComposerSend, Messages, SteerSend, textOf } from '../chat/thread'
import { useChatSession } from '../chat/useChatSession'
import { FieldMic } from '../dictation/MicButton'
import { pendingPlace } from '../dictation/takes'
import { useChatPlace } from '../dictation/useChatPlace'
import { useT } from '../i18n/I18nProvider'
import { useNav } from '../shell/Nav'
import { ViewHead } from '../shell/ViewHead'
import { isUnlimited } from '../../shared/sharing'
import { EndedPage, StateLine } from './ConnectionState'
import { GuestAvatar } from './parts'
import { FilesContext } from './StrangerFiles'
import { StrangerLinks } from './StrangerLinks'
import { arrived, dropUnsent, keepUnsent, sentBeside, sinceNow, useUnsent, type Since, type Unsent } from './unsent'
import { GuestToolCard } from './GuestToolCard'
import { ToolsBanner } from './ToolsBanner'
import { useConversationQuestions, useRemoteBot, type RemoteBot } from './useGuest'
import { useNewest } from './useNewest'

/** How many messages of today's are used up, of how many. */
export function usedToday(bot: { dailyLimit: number; remaining: number }): { used: number; limit: number } {
  return { used: Math.min(bot.dailyLimit, Math.max(0, bot.dailyLimit - bot.remaining)), limit: bot.dailyLimit }
}

/** 11: the conversation with a lent bot. What a guest may not do is not here at all. */
export function RemoteChat(props: ChatViewProps) {
  const remote = useRemoteBot(props.profile)
  if (remote.reach === 'ended') return <EndedPage connection={remote.connection} />
  return <RemoteThread {...props} remote={remote} />
}

function RemoteThread({ storedId, profile, embedded, headless, onCreated, onTitle, draft, start, dictation, onPickBot, remote }: ChatViewProps & { remote: RemoteBot }) {
  const { t } = useT()
  const nav = useNav()
  const { bot, host, name, reach } = remote
  const dictated = useChatPlace(profile, storedId, dictation ?? start?.dictation)
  const s = useChatSession(storedId, profile, {
    onCreated: (id) => {
      dictated.created(id)
      onCreated?.(id)
    }
  })
  useEffect(() => {
    if (s.title) onTitle?.(s.title)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [s.title])
  const att = useAttachments(profile, storedId)
  const attRef = useRef(att)
  attRef.current = att
  const open = reach === 'live'
  /** It can be asked, if not be written to. */
  const there = open || reach === 'quota'
  const mayUpload = !!bot?.rules.folder?.write
  const { isPending: uploading, ready } = att

  const key = storedId || profile
  const keyNow = useRef<string | null>(null)
  useEffect(() => {
    keyNow.current = key
    return () => void (keyNow.current = null)
  }, [key])
  const unsent = useUnsent(key)
  // One that the loaded conversation shows was sent. Not at the first look after a change: what is on screen is the other one's.
  const looked = useRef<string | null>(null)
  useEffect(() => {
    if (looked.current === key) for (const u of unsent) if (arrived(u, s.messages)) dropUnsent(key, u.id)
    looked.current = key
  }, [key, unsent, s.messages])
  /** What could not be sent goes back to where it was written, or is kept beside it when something else is there by now. */
  const putBack = (text: string, since: Since, files: readonly Attachment[] = []): void => {
    const composer = runtime.thread.composer
    const here = keyNow.current === key
    if (here && !composer.getState().text) return composer.setText(text)
    keepUnsent(key, { text, files: files.flatMap((f) => f.path ?? []), since })
    if (here) attRef.current.removeMany(files.map((f) => f.id))
  }
  const send = async (text: string) => {
    const items = attRef.current.items
    const since = sinceNow(s.messages, text)
    if (s.isRunning || !open || items.some((a) => !a.path)) return putBack(text, since)
    if (!(await s.send(text, items.map((a) => a.path as string)))) return putBack(text, since, items)
    sentBeside(key, text)
    attRef.current.removeMany(items.map((a) => a.id))
  }
  const sendAgain = async (u: Unsent) => {
    const since = sinceNow(s.messages, u.text)
    dropUnsent(key, u.id)
    if (await (s.isRunning ? s.steer(u.text) : s.send(u.text, u.files))) sentBeside(key, u.text)
    else keepUnsent(key, { text: u.text, files: u.files, since })
  }
  const newest = useNewest(s.messages, s.loadingOlder)
  const older = () => {
    if (newest.more()) return
    newest.fetched()
    void s.loadOlder()
  }
  const runtime = useExternalStoreRuntime({
    messages: newest.shown,
    isRunning: s.isRunning,
    isDisabled: !open || !!s.readOnly,
    isSendDisabled: s.loading,
    convertMessage: toThreadMessageLike,
    onNew: (m: AppendMessage) => send(textOf(m)),
    onCancel: s.stop
  })
  const steer = () => {
    const composer = runtime.thread.composer
    const text = composer.getState().text
    if (!text.trim() || attRef.current.items.length) return
    composer.setText('')
    const since = sinceNow(s.messages, text)
    void s.steer(text).then((ok) => (ok ? sentBeside(key, text) : putBack(text, since)))
  }
  const pickBot = (to: string) => {
    const spoken = pendingPlace(dictated.place)
    onPickBot?.(to, { draft: runtime.thread.composer.getState().text || undefined, ...(spoken ? { start: { dictation: spoken } } : {}) })
  }
  const draftRef = useRef(draft)
  useEffect(() => {
    if (draftRef.current) runtime.thread.composer.setText(draftRef.current)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  const waiting = s.pending.length > 0
  // A lent bot's background review is the host's: no skill cards here.
  const ctx = useMemo<ChatContextValue>(() => ({ profile, skills: {}, waiting }), [profile, waiting])
  const [texts] = useState(() => new StrangerTexts())
  const today = bot && usedToday(bot)
  // 17: its own questions only; those of the others wait in the stack (GuestToolStack).
  const tools = useConversationQuestions(storedId || null)
  const placeholder = open ? t('guest.chat.placeholder', { name }) : reach === 'unreachable' ? t('guest.chat.offline', { host }) : t('guest.chat.off')

  return (
    <ChatContext.Provider value={ctx}>
      <FilesContext.Provider value={bot?.rules.folder ? profile : null}>
        <StrangerLinks>
          <AssistantRuntimeProvider runtime={runtime}>
            <ThreadPrimitive.Root className={embedded ? 'chat chat-embedded' : 'chat'}>
              {!embedded && !headless && (
                <ViewHead
                  left={
                    <span className="gs-chat-head">
                      <GuestAvatar bot={bot ?? { name, avatar: null }} size={24} />
                      <h1 className="view-head-title">{name}</h1>
                      <p className="view-head-meta">{t('guest.runsAt', { host })}</p>
                    </span>
                  }
                  rowClassName="chat-head-row"
                >
                  {today && <span className="gs-pill gs-pill-dim">{isUnlimited(today.limit) ? t('guest.chat.todayUnlimited', { count: today.used }) : t('guest.chat.today', today)}</span>}
                </ViewHead>
              )}
              <ThreadPrimitive.Viewport className="chat-viewport">
                <div className="chat-col">
                  {(newest.hidden || s.hasOlder) && (
                    <button type="button" className="chat-older btn-ghost" disabled={!newest.hidden && (s.loadingOlder || !there)} onClick={older}>
                      {t('chat.loadOlder')}
                    </button>
                  )}
                  <StrangerTextsContext.Provider value={texts}>
                    <Messages />
                  </StrangerTextsContext.Provider>
                  {s.notices.map((n, i) => (
                    <p key={i} className="msg msg-system">
                      {n}
                    </p>
                  ))}
                  <fieldset className="gs-questions" disabled={!there}>
                    {s.pending.map((r) => (r.method === 'clarify' ? <ClarifyCard key={r.id} request={r} onRespond={s.respond} /> : null))}
                  </fieldset>
                  {tools.map((q) => (
                    <GuestToolCard key={q.id} q={q} />
                  ))}
                  {s.unanswered && (
                    <p className="gs-waiting" role="status">
                      {t('guest.chat.unanswered', { host })}
                    </p>
                  )}
                  {s.waiting && (
                    <p className="gs-waiting" role="status">
                      {t('guest.chat.waiting', { host })}
                    </p>
                  )}
                </div>
              </ThreadPrimitive.Viewport>
              <div className="chat-bottom">
                <div className="chat-col">
                  <ToolsBanner on={s.guestTools} memory={bot?.rules.memory} />
                  <StateLine remote={remote} />
                  <UnsentList list={unsent} busy={!open || !!s.readOnly || s.loading} running={s.isRunning} onSend={(u) => void sendAgain(u)} onDrop={(u) => dropUnsent(key, u.id)} />
                  {/* That the host is away, the line above says. */}
                  {s.error && (there || s.error !== t('errors.guest.unreachable')) && (
                    <p className="chat-error" role="alert">
                      {s.error}
                    </p>
                  )}
                  {s.readOnly ? (
                    <div className="chat-readonly gs-readonly">
                      <span>{t(s.readOnly === 'oldRules' ? 'chat.readOnly.oldRules' : 'guest.chat.readOnly')}</span>
                      {open && (
                        <button type="button" className="st-btn" onClick={() => nav.openSession('', profile, runtime.thread.composer.getState().text || undefined)}>
                          {t('guest.newChat')}
                        </button>
                      )}
                    </div>
                  ) : (
                    <ComposerPrimitive.Root className={open ? 'composer' : 'composer gs-composer-off'} data-dictate="">
                      <AttachChips items={att.items} error={att.error} onRemove={att.remove} />
                      <ComposerPrimitive.Input
                        className="composer-input"
                        onKeyDown={(e) => {
                          if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing) return
                          const typed = e.currentTarget.value.trim()
                          if (s.isRunning && typed && att.items.length === 0) {
                            e.preventDefault()
                            steer()
                          } else if (uploading) e.preventDefault()
                          else if (ready > 0 && !typed) {
                            e.preventDefault()
                            void send('')
                          }
                        }}
                        placeholder={placeholder}
                        aria-label={placeholder}
                        rows={1}
                        maxRows={8}
                        submitMode="enter"
                        autoFocus
                      />
                      <div className="composer-bar">
                        {onPickBot && !storedId && s.messages.length === 0 && !s.isRunning && (
                          // Its own files stay: they are on the host's machine.
                          <ChatBotPicker value={profile} disabled={uploading} onPick={pickBot} />
                        )}
                        {mayUpload && open && <AttachButton onFiles={(f) => void att.add(f)} />}
                        <span className="gs-spacer" />
                        {open && <FieldMic place={dictated.place} />}
                        {open && s.isRunning && <SteerSend disabled={att.items.length > 0} onSteer={steer} />}
                        {s.isRunning ? (
                          <ComposerPrimitive.Cancel className="composer-send" aria-label={t('screen.stop')} title={t('screen.stop')} disabled={!there}>
                            <Square size={12} strokeWidth={1.6} fill="currentColor" aria-hidden />
                          </ComposerPrimitive.Cancel>
                        ) : (
                          <ComposerSend blocked={uploading || !open} readyCount={ready} loading={s.loading} onSendFiles={() => void send('')} />
                        )}
                      </div>
                    </ComposerPrimitive.Root>
                  )}
                  <p className="gs-readable">{t('guest.chat.readable', { host })}</p>
                </div>
              </div>
            </ThreadPrimitive.Root>
          </AssistantRuntimeProvider>
        </StrangerLinks>
      </FilesContext.Provider>
    </ChatContext.Provider>
  )
}

/** Messages that could not be sent, and could not go back into the composer. */
function UnsentList({ list, busy, running, onSend, onDrop }: { list: readonly Unsent[]; busy: boolean; running: boolean; onSend: (u: Unsent) => void; onDrop: (u: Unsent) => void }) {
  const { t } = useT()
  return list.map((u) => (
    <div key={u.id} className="gs-unsent" role="group" aria-label={t('guest.unsent.title')}>
      <div className="gs-unsent-text">
        <b>{t('guest.unsent.title')}</b>
        {u.text && <p>{u.text}</p>}
        {u.files.map((f) => (
          <p key={f}>{attachmentName(f)}</p>
        ))}
      </div>
      <button type="button" className="st-btn" disabled={busy || (running && u.files.length > 0)} onClick={() => onSend(u)}>
        {t('guest.unsent.again')}
      </button>
      <button type="button" className="st-btn" onClick={() => onDrop(u)}>
        {t('guest.unsent.drop')}
      </button>
    </div>
  ))
}
