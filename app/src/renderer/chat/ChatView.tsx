import {
  AssistantRuntimeProvider,
  ComposerPrimitive,
  ThreadPrimitive,
  useExternalStoreRuntime,
  type AppendMessage
} from '@assistant-ui/react'
import { Columns2, Square, SquareTerminal } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { SECRET_METHODS, type ServerRequest } from '../../shared/chat'
import { extractArtifacts } from '../artifacts/extract'
import { PaneLinks } from '../artifacts/links'
import { isMobile } from '../mobile/platform'
import { useOptionalPaneHost } from '../shell/PaneHost'
import { AttachButton, AttachChips, useAttachments } from './ComposerAttach'
import { ComposerMore, moreAttr } from './ComposerMore'
import { ComposerTools } from './ComposerTools'
import { ContextMeter } from './ContextMeter'
import { APP_ICONS, isCommandOf, leadingSlash, SlashMenu, useSlashCatalog, type AppCommand } from './SlashMenu'
import type { SlashOutput } from './useChatSession'
import { ErrorBoundary } from '../ui/ErrorBoundary'
import { ChatContext, type ChatContextValue } from './context'
import { toThreadMessageLike } from './model'
import type { ChatStart } from './start'
import { ApprovalCard } from './requests/ApprovalCard'
import { ClarifyCard } from './requests/ClarifyCard'
import { SecretCard } from './requests/SecretCard'
import { InfoButton, InfoSidebar, readInfoOpen, writeInfoOpen } from './InfoSidebar'
import { useLiveDots } from './panel/liveDot'
import { useInfoPanel } from './panel/useInfoPanel'
import { TakeoverCard } from './panel/browser/TakeoverCard'
import { ScreenHoldBanner } from './panel/screen/ScreenHoldBanner'
import { ProjectChip, ProjectKnown } from '../projects/ProjectChip'
import { ProjectPicker } from '../projects/ProjectPicker'
import { useProjects } from '../projects/useProjects'
import { ViewHead } from '../shell/ViewHead'
import { useSessionTasks } from './SessionTasks'
import { ComposerSend, Messages, SteerSend, textOf } from './thread'
import { useChatSession } from './useChatSession'
import { skillsByMessage, useLearnedSkills } from './useLearnedSkills'
import { EmptyLogo } from './EmptyLogo'
import { BackgroundPattern } from '../ui/BackgroundPattern'
import { SHARE_PROFILE } from '../../shared/sharing'
import { isRemote } from '../../shared/sharing-guest'
import { RemoteChat } from '../guest/RemoteChat'
import './chat.css'
import './turn.css'
import { useT } from '../i18n/I18nProvider'
import { MAIN_BOT } from '../../shared/main-bot'
import { useBotNames } from '../hooks/useBotNames'

export interface ChatViewProps {
  /** Stored session id; null = a new, empty conversation (created on the first send). */
  storedId: string | null
  profile: string
  /** Bot display name for the composer placeholder. */
  displayName?: string
  /** Rendered inside a pane tab: no "open in column" button. */
  inPane?: boolean
  /** Embedded in another view's card (inbox discussion): no header row, the card has its own title. */
  embedded?: boolean
  /** The host draws its own title row (bot page Conversations/Runs): no header row, everything else as usual. */
  headless?: boolean
  onCreated?: (storedId: string) => void
  /** The conversation has its first message (sent or loaded). */
  onStarted?: () => void
  /** Text put into the composer once when the view opens (not sent). */
  draft?: string
  /** Send `draft` as soon as the conversation can take it (a new conversation started from a bot's home). */
  sendDraft?: boolean
  /** With `sendDraft`: the files, model or command the conversation starts with. */
  start?: ChatStart
  /** Called with the real session title once known (lets a pane tab show it). */
  onTitle?: (title: string) => void
  /** The project of a new conversation, picked where the host shows it (the phone's header): the composer has no picker then. */
  newProject?: string | null
}

/** A guest's conversation in the inbox is opened to be read from the request's beginning. */
const STILL = { autoScroll: false, scrollToBottomOnInitialize: false, scrollToBottomOnRunStart: false, scrollToBottomOnThreadSwitch: false }

const READ_ONLY_KEYS = {
  elsewhere: 'chat.readOnly.elsewhere',
  automatic: 'chat.readOnly.automatic',
  oldRules: 'chat.readOnly.oldRules',
  guest: 'chat.readOnly.guest'
} as const

/** Output of an engine `/command` run in this conversation. */
function SlashOutputCard({ out }: { out: SlashOutput }) {
  const { t } = useT()
  return (
    <div className={`slash-out${out.error ? ' slash-out-error' : ''}`} role={out.error ? 'alert' : undefined}>
      <div className="slash-out-head">
        <SquareTerminal size={12} strokeWidth={1.7} aria-hidden />
        <span>{out.command}</span>
        {out.text === null && <span className="slash-out-busy">{t('chat.slash.running')}</span>}
      </div>
      {out.text !== null && <pre className="slash-out-body">{out.text}</pre>}
    </div>
  )
}

function RequestCard({ request, onRespond }: { request: ServerRequest; onRespond: (id: string, result: object) => Promise<void> }) {
  if (request.method === 'approval') return <ApprovalCard request={request} onRespond={onRespond} />
  if (request.method === 'clarify') return <ClarifyCard request={request} onRespond={onRespond} />
  if (SECRET_METHODS.has(request.method)) return <SecretCard request={request} onRespond={onRespond} />
  return null
}

/** The chat, behind an error boundary: a render crash shows a fallback, not a blank window. A lent bot has its own. */
export function ChatView(props: ChatViewProps) {
  return (
    <ErrorBoundary resetKey={props.storedId}>
      {isRemote(props.profile) ? <RemoteChat {...props} /> : <ChatViewInner {...props} />}
    </ErrorBoundary>
  )
}

function ChatViewInner({ storedId, profile, displayName, inPane, embedded, headless, onCreated, onStarted, onTitle, draft, sendDraft, start, newProject: hostProject }: ChatViewProps) {
  const names = useBotNames()
  const botName = (profile !== MAIN_BOT && displayName) || names(profile)
  const { t } = useT()
  const startRef = useRef(start)
  const pendingModelRef = useRef<string | undefined>(undefined)
  /** The conversation the first send created here, until the parent adopts it as `storedId`. */
  const [createdId, setCreatedId] = useState<string | null>(null)
  const [openToken, setOpenToken] = useState(0)
  const [more, setMore] = useState(false)
  /** The project that a new conversation is stored with. */
  const [ownProject, setNewProject] = useState(start?.project ?? null)
  const newProject = hostProject !== undefined ? hostProject : ownProject
  const { loaded: projectsLoaded, byId: projectById } = useProjects()
  const projectRef = useRef<string | undefined>(undefined)
  // One that was deleted, or switched off, since it was picked; before the first answer nothing is known of it.
  projectRef.current = newProject && (!projectsLoaded || projectById(newProject)) ? newProject : undefined
  // The view is not remounted when the selected conversation changes: drop per-conversation state.
  useEffect(() => {
    pendingModelRef.current = storedId === null ? startRef.current?.model : undefined
    setNewProject(storedId === null ? (startRef.current?.project ?? null) : null)
    setCreatedId(null)
  }, [profile, storedId])
  const s = useChatSession(storedId, profile, {
    onCreated: (id) => {
      setCreatedId(id)
      onCreated?.(id)
    },
    getCreateModel: () => pendingModelRef.current,
    getCreateProject: () => projectRef.current
  })
  const sessionTitle = s.title
  useEffect(() => {
    if (sessionTitle) onTitle?.(sessionTitle)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionTitle])
  const hasMessages = s.messages.length > 0
  useEffect(() => {
    if (hasMessages) onStarted?.()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hasMessages])
  const att = useAttachments(profile)
  const attRef = useRef(att)
  attRef.current = att
  // Per-conversation state: attachments belong to the conversation they were picked in.
  useEffect(() => attRef.current.reset(), [profile, storedId])
  const pendingUploads = att.items.some((a) => !a.path)
  const readyCount = att.items.filter((a) => a.path).length
  /** Sends the text with the READY files; the chips go only once the send was accepted. A still-uploading chip blocks it. */
  const sendWithFiles = async (text: string) => {
    if (s.isRunning) return
    const items = attRef.current.items
    if (items.some((a) => !a.path)) return
    const sent = items.filter((a) => a.path)
    const ok = await s.send(text, sent.map((a) => a.path as string))
    if (ok) attRef.current.removeMany(sent.map((a) => a.id))
  }
  /** Mid-turn send of the composer text (text only: files cannot join a running turn). */
  const steerComposer = () => {
    const composer = runtime.thread.composer
    const text = composer.getState().text
    if (!text.trim() || attRef.current.items.length) return
    composer.setText('')
    void s.steer(text).then((ok) => {
      if (!ok && !composer.getState().text) composer.setText(text)
    })
  }
  const catalog = useSlashCatalog(profile, storedId)
  /** `/name …` where name is an engine command or skill (a path like /Users/… is not). */
  const isEngineCommand = (text: string) => isCommandOf(catalog, text)
  const runSlash = async (text: string) => {
    const r = await s.runSlash(text)
    if (r?.kind === 'prefill') runtime.thread.composer.setText(r.message)
  }
  const pickEngine = (cmd: { name: string; takesArg: boolean }) => {
    if (cmd.takesArg) {
      runtime.thread.composer.setText(`/${cmd.name} `)
      requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>('.composer-input')?.focus())
    } else void runSlash(`/${cmd.name}`)
  }
  // The context meter reads the occupancy again once a turn or a command finished.
  const usageKeyRef = useRef(0)
  if (!s.isRunning) usageKeyRef.current = s.messages.length * 1000 + s.slashOutputs.filter((o) => o.text !== null).length
  const host = useOptionalPaneHost()
  const runtime = useExternalStoreRuntime({
    messages: s.messages,
    isRunning: s.isRunning,
    isDisabled: !!s.readOnly,
    isSendDisabled: s.loading,
    convertMessage: toThreadMessageLike,
    onNew: (m: AppendMessage) => {
      const text = textOf(m)
      if (isEngineCommand(text)) return runSlash(text)
      return sendWithFiles(text)
    },
    onCancel: s.stop
  })
  const draftRef = useRef(draft)
  const sendRef = useRef(!!sendDraft)
  useEffect(() => {
    if (draftRef.current && !sendRef.current) runtime.thread.composer.setText(draftRef.current)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  // Sent once, when the session can take it (not while it loads).
  useEffect(() => {
    const first = startRef.current
    if (!sendRef.current || s.loading || !(draftRef.current || first?.files?.length)) return
    sendRef.current = false
    // The command list of this view is not loaded yet, so the starter says whether the text is a command.
    if (first?.command) {
      if (first.files) attRef.current.restore(first.files) // a command takes no files: they wait for the next message
      void runSlash(draftRef.current ?? '')
      return
    }
    const files = first?.files
    if (files?.length) {
      void s.send(draftRef.current ?? '', files.map((f) => f.path)).then((ok) => {
        if (!ok) attRef.current.restore(files)
      })
      return
    }
    if (!draftRef.current) return
    runtime.thread.composer.setText(draftRef.current)
    runtime.thread.composer.send()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [s.loading, runtime])
  const learned = useLearnedSkills(storedId ?? createdId, profile)
  // Compared by content: streaming changes `messages` all the time, the cards only rarely.
  const skillsKey = JSON.stringify(skillsByMessage(s.messages, learned))
  const waiting = s.pending.length > 0
  const ctx = useMemo<ChatContextValue>(() => ({ profile, skills: JSON.parse(skillsKey), waiting }), [profile, skillsKey, waiting])
  const artifacts = useMemo(() => extractArtifacts(s.messages), [s.messages])
  const showArtifacts = artifacts.length > 0 && !!host
  const tasks = useSessionTasks(storedId, profile)
  const artifactMeta = useMemo(
    () => ({ bot: botName, stamps: Object.fromEntries(s.messages.map((m) => [m.id, m.createdAt])) }),
    [s.messages, botName]
  )
  // The sidebar is per conversation: hidden by default, and stays open in a conversation until closed there.
  const infoKey = typeof storedId === 'string' && storedId ? `${profile}:${storedId}` : null
  const [infoOpen, setInfoOpenState] = useState(() => readInfoOpen(infoKey))
  useEffect(() => setInfoOpenState(readInfoOpen(infoKey)), [infoKey])
  const setInfoOpen = (open: boolean) => {
    setInfoOpenState(open)
    writeInfoOpen(infoKey, open)
  }
  const openInfo = useCallback(() => {
    setInfoOpenState(true)
    writeInfoOpen(infoKey, true)
  }, [infoKey])
  const panel = useInfoPanel(infoKey, openInfo)
  const dots = useLiveDots(profile, s.pending, s.messages)
  const showTasks = tasks.length > 0
  // The Browser and Screen tabs make the panel useful in every stored conversation.
  const showInfo = !isMobile() && (showTasks || showArtifacts || infoKey != null)
  const showColumn = !isMobile() && !!host && typeof storedId === 'string' && !inPane
  const isNew = storedId === null && createdId === null
  const placeholder = `${t('chat.placeholder.bot', { name: botName })}${isMobile() ? '' : t('chat.placeholder.keys')}`
  const profileLabel = profile === MAIN_BOT ? t('chat.defaultProfile') : botName
  const appCommands: AppCommand[] = [
    ...(host ? [{ name: t('chat.cmd.newName'), description: t('sessions.new'), icon: APP_ICONS.new, run: () => host.open({ kind: 'chat', title: t('sessions.new'), sessionId: '', profile }, { inPlace: true }) }] : []),
    { name: t('chat.cmd.modelName'), description: t('chat.cmd.model'), icon: APP_ICONS.model, run: () => (setMore(true), setOpenToken((n) => n + 1)) },
    ...(showColumn ? [{ name: t('chat.cmd.tabName'), description: t('sessions.openInTab'), icon: APP_ICONS.column, run: () => host.open({ kind: 'chat', title: botName, sessionId: storedId, profile }, { newColumn: true }) }] : [])
  ]
  const statusLine =
    s.status === 'live' ? null : s.status === 'unsupported' ? t('chat.status.unsupported') : t('chat.status.connecting')

  return (
    <ChatContext.Provider value={ctx}>
      <PaneLinks codePaths>
        <AssistantRuntimeProvider runtime={runtime}>
          <ThreadPrimitive.Root className={`chat${infoOpen && showInfo ? ' chat-info-open' : ''}${embedded ? ' chat-embedded' : ''}`}
            style={infoOpen && showInfo ? ({ '--info-w': `${panel.width}px` } as CSSProperties) : undefined}
          >
            {!embedded && !headless && !isMobile() && <BackgroundPattern />}
            {!embedded && !headless && (s.title || showInfo || showColumn) && (
              <ViewHead
                title={s.title || t('bots.row.chat')}
                meta={`${profileLabel} · ${t('chat.messages', { count: s.messages.length })}`}
                rowClassName="chat-head-row"
              >
                {showColumn && (
                  <button
                    type="button"
                    className="btn-ghost chat-column-btn"
                    aria-label={t('chat.openInColumn')}
                    title={t('chat.openInColumn')}
                    onClick={() => host.open({ kind: 'chat', title: botName, sessionId: storedId, profile }, { newColumn: true })}
                  >
                    <Columns2 size={14} strokeWidth={1.6} aria-hidden />
                  </button>
                )}
                {infoKey && storedId && <ProjectChip profile={profile} id={storedId} />}
                {showInfo && <InfoButton count={tasks.length + artifacts.length} open={infoOpen} dot={dots.any} onClick={() => setInfoOpen(!infoOpen)} />}
              </ViewHead>
            )}
            <ThreadPrimitive.Viewport className="chat-viewport" {...(embedded && SHARE_PROFILE.test(profile) ? STILL : {})}>
              {storedId === null && !embedded && s.messages.length === 0 && s.slashOutputs.length === 0 && <EmptyLogo />}
              <div className="chat-col">
                {s.hasOlder && (
                  <button type="button" className="chat-older btn-ghost" disabled={s.loadingOlder} onClick={() => void s.loadOlder()}>
                    {t('chat.loadOlder')}
                  </button>
                )}
                {storedId && !embedded && !s.hasOlder && s.messages.length > 0 && <ProjectKnown profile={profile} id={storedId} />}
                <Messages />
                {s.notices.map((n, i) => (
                  <p key={i} className="msg msg-system">
                    {n}
                  </p>
                ))}
                {s.slashOutputs.map((o) => (
                  <SlashOutputCard key={o.id} out={o} />
                ))}
                {s.pending.map((r) => (
                  <RequestCard key={r.id} request={r} onRespond={s.respond} />
                ))}
                {!embedded && <TakeoverCard profile={profile} sessionId={storedId ?? null} infoKey={infoKey} bot={botName} />}
              </div>
            </ThreadPrimitive.Viewport>
            <div className="chat-bottom">
              <div className="chat-col">
                {!embedded && <ScreenHoldBanner profile={profile} bot={botName} />}
                {statusLine && <p className="chat-status">{statusLine}</p>}
                {s.error && (
                  <p className="chat-error" role="alert">
                    {s.error}
                  </p>
                )}
                {s.readOnly ? (
                  <p className="chat-readonly">{t(READ_ONLY_KEYS[s.readOnly])}</p>
                ) : (
                  <ComposerPrimitive.TriggerPopoverRoot>
                  <ComposerPrimitive.Root
                    className="composer"
                    {...moreAttr(more)}
                    onKeyDown={(e) => {
                      if (e.metaKey && e.shiftKey && e.key.toLowerCase() === 'm') {
                        e.preventDefault()
                        setOpenToken((t) => t + 1)
                      }
                    }}
                  >
                    <SlashMenu
                      matcher={leadingSlash}
                      app={appCommands}
                      engine={catalog}
                      onEngine={pickEngine}
                    />
                    <AttachChips items={att.items} error={att.error} onRemove={att.remove} />
                    <ComposerPrimitive.Input
                      className="composer-input"
                      onKeyDown={(e) => {
                        if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing) return
                        // While the bot works, Enter sends the text into the running turn (a /command keeps its popover).
                        const typed = e.currentTarget.value
                        if (s.isRunning && typed.trim() && !typed.startsWith('/') && att.items.length === 0) {
                          e.preventDefault()
                          steerComposer()
                          return
                        }
                        // Block while an upload is in flight; with files and no text assistant-ui would not send at all.
                        if (pendingUploads) e.preventDefault()
                        else if (readyCount > 0 && !e.currentTarget.value.trim()) {
                          e.preventDefault()
                          if (s.isRunning) return
                          void sendWithFiles('')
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
                      {isNew && !embedded && hostProject === undefined && <ProjectPicker value={newProject} onChange={setNewProject} allowNone />}
                      <ComposerMore open={more} onToggle={() => setMore(!more)} />
                      <AttachButton onFiles={(f) => (setMore(false), void att.add(f))} />
                      <ComposerTools
                        key={`${profile}:${storedId ?? 'new'}`}
                        profile={profile}
                        profileLabel={profileLabel}
                        sessionKey={infoKey}
                        openToken={openToken}
                        renderContext={(w) => <ContextMeter storedId={storedId} fallbackWindow={w} refreshKey={usageKeyRef.current} />}
                        hasSession={storedId != null || createdId != null}
                        onModelChosen={(m) => {
                          pendingModelRef.current = m
                        }}
                      />
                      {s.isRunning && <SteerSend disabled={att.items.length > 0} onSteer={steerComposer} />}
                      {s.isRunning ? (
                        <ComposerPrimitive.Cancel className="composer-send" aria-label={t('screen.stop')} title={t('screen.stop')}>
                          <Square size={12} strokeWidth={1.6} fill="currentColor" aria-hidden />
                        </ComposerPrimitive.Cancel>
                      ) : (
                        <ComposerSend blocked={pendingUploads} readyCount={readyCount} loading={s.loading} onSendFiles={() => void sendWithFiles('')} />
                      )}
                    </div>
                  </ComposerPrimitive.Root>
                  </ComposerPrimitive.TriggerPopoverRoot>
                )}
              </div>
            </div>
            {!embedded && infoOpen && showInfo && (
              <InfoSidebar
                tasks={tasks}
                artifacts={artifacts}
                meta={artifactMeta}
                onClose={() => setInfoOpen(false)}
                tab={panel.tab}
                onTab={panel.setTab}
                liveWidth={panel.liveWidth}
                onLiveWidth={panel.setLiveWidth}
                profile={profile}
                sessionKey={infoKey ?? ''}
                messages={s.messages}
                pendingRequests={s.pending}
                onRespond={s.respond}
                dots={dots}
              />
            )}
          </ThreadPrimitive.Root>
        </AssistantRuntimeProvider>
      </PaneLinks>
    </ChatContext.Provider>
  )
}
