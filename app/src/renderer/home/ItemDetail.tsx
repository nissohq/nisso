import type { TFunction } from 'i18next'
import { serverAppUrl } from '../apps/open-app'
import { isOnMac, isVpsView } from '../mobile/platform'
import { useT } from '../i18n/I18nProvider'
import type { Lang } from '../../shared/i18n'
import { formatDate, formatTime } from '../../shared/i18n/format'
import { SkillLearnedCard } from '../chat/parts/SkillLearnedCard'
import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react'
import { Check, Clock, Cpu, Info, MessageSquare, UserPlus } from 'lucide-react'
import { actionsForItem, canDiscuss as canDiscussItem, isQuestion, isTodo, itemSummary, itemTitle, SEVERITY_KEY, STUCK_KIND_KEY, isButtonReply, type InboxItem, type InboxKind } from '../../shared/inbox'
import type { TaskDetail } from '../../shared/home'
import { botNamesOf, useBots } from '../hooks/useBotNames'
import { useNav } from '../shell/Nav'
import { useOptionalPaneHost } from '../shell/PaneHost'
import { normalizeSignal, parseSignal, signalLine, stripSignal } from '../../shared/signals'
import { Markdown } from '../ui/Markdown'
import { relativeTime } from '../ui/relativeTime'
import { fullTime, messageTime } from '../ui/messageTime'
import { CLOSED_LABEL_KEY } from './InboxRow'
import { errorText } from '../ui/errorText'
import { BotAvatar } from '../bots/BotAvatar'
import { reasonOf, senderOf, subjectOf } from '../../shared/inboxText'
import { DiscussionPanel } from './DiscussionPanel'
import { GuestJoin } from './GuestJoin'
import { openGuest } from '../settings/sharing/guestSignal'
import { openSettings } from '../settings/sectionStore'
import { StrandedTasks } from './StrandedTasks'
import { InlineAnswer } from './InlineAnswer'
import { QuestionCard } from './QuestionCard'
import { SnoozeMenu } from './SnoozeMenu'
import { linkifyPaths, onBehalfOf, taskThread, type ThreadMsg } from '../../shared/taskThread'
import { ProposalCard } from '../projects/ProposalCard'
import { PaneLinks } from '../artifacts/links'

interface Props {
  item?: InboxItem
  task?: { board: string; taskId: string }
  onClose: () => void
  /** Called with the loaded task title (task mode), e.g. to name the pane tab. */
  onTitle?: (title: string) => void
  /**
   * After a reply was sent. When given, the parent shows the confirmation (the item resolves and this detail
   * unmounts); otherwise the detail shows it itself for 4 s and then closes.
   */
  onSent?: (message: string) => void
  /**
   * The item has left the inbox (the bot unblocked it, an approval went through in the discussion…) and this is
   * the last snapshot: shown with a neutral "Closed" chip, without action buttons; an open discussion stays.
   */
  resolved?: boolean
  /** Reports whether the embedded discussion is open (false on mount), so a parent can keep a resolved snapshot. */
  onDiscussingChange?: (open: boolean) => void
  /** The page's header (back, paging, ⋯ menu), shown on top; with it the page owns the snooze and the close menu. */
  header?: ReactNode
}

export const SENT_MS = 4000

export function Attachment({ board, id, name }: { board: string; id: number; name: string }) {
  const [src, setSrc] = useState<string | null>(null)
  useEffect(() => {
    let live = true
    window.nisso
      .attachmentDataUrl(board, id)
      .then((u) => live && setSrc(u))
      .catch(() => {})
    return () => {
      live = false
    }
  }, [board, id])
  const host = useOptionalPaneHost()
  if (!src) return null
  const img = <img className="detail-img" src={src} alt={name} />
  if (!host) return img
  // Opens as an image tab (data URL, not persisted); Cmd+click: new column.
  return (
    <button
      type="button"
      className="detail-img-btn"
      aria-label={name}
      onClick={(e) => host.open({ kind: 'image', title: name, dataUrl: src }, { newColumn: e.metaKey })}
    >
      {img}
    </button>
  )
}

type Tone = 'warn' | 'bad' | 'ok' | 'neutral'
const STATUS_CHIP: Record<InboxKind, { labelKey: string; tone: Tone }> = {
  approval: { labelKey: 'home.status.awaitingApproval', tone: 'warn' },
  'chat-approval': { labelKey: 'home.status.awaitingApproval', tone: 'warn' },
  blocked: { labelKey: 'home.status.awaitingReply', tone: 'warn' },
  failed: { labelKey: 'home.status.failed', tone: 'bad' },
  done: { labelKey: 'home.status.done', tone: 'ok' },
  cron: { labelKey: 'home.status.cronResult', tone: 'neutral' },
  stuck: { labelKey: 'home.status.stuck', tone: 'bad' },
  ask: { labelKey: 'home.status.awaitingReply', tone: 'warn' },
  skill: { labelKey: 'home.status.newSkill', tone: 'neutral' },
  app: { labelKey: 'home.status.publishedApp', tone: 'neutral' },
  takeover: { labelKey: 'home.status.awaitingTakeover', tone: 'warn' },
  engine: { labelKey: 'home.status.failed', tone: 'bad' },
  homebase: { labelKey: 'home.status.stuck', tone: 'bad' },
  'guest-join': { labelKey: 'home.status.awaitingApproval', tone: 'warn' },
  project: { labelKey: 'home.status.awaitingApproval', tone: 'warn' },
  cronMissed: { labelKey: 'home.status.missedRun', tone: 'warn' },
  notice: { labelKey: 'home.status.notice', tone: 'neutral' }
}
function statusChipForTask(status: string): { labelKey: string; tone: Tone } | null {
  if (status === 'review') return STATUS_CHIP.approval
  if (status === 'blocked') return STATUS_CHIP.blocked
  if (status === 'done') return STATUS_CHIP.done
  if (status === 'running') return { labelKey: 'home.status.running', tone: 'neutral' }
  return null
}

/** Preview / change links found in the bot's summary, shown as a key–value list. */
export function linksIn(text: string, t: TFunction): { label: string; text: string; url: string }[] {
  const urls = [...new Set(text.match(/https?:\/\/[^\s)<>\]"'`]+/g) ?? [])].map((u) => u.replace(/[.,;:]+$/, ''))
  const out: { label: string; text: string; url: string }[] = []
  const preview = urls.find((u) => /vercel\.app|netlify\.app|pages\.dev|preview/i.test(u))
  if (preview) out.push({ label: 'Preview', text: preview.replace(/^https?:\/\//, ''), url: preview })
  const change = urls.find((u) => /github\.com\/.+\/(pull|compare|commit)\//.test(u))
  if (change) out.push({ label: t('home.detail.change'), text: /\/pull\//.test(change) ? t('home.detail.openPr') : t('home.detail.openDiff'), url: change })
  return out
}

const EVENT_TEXT: Record<string, (who: string, p: Record<string, unknown>, t: TFunction) => string> = {
  created: (_w, _p, t) => t('home.event.created'),
  claimed: (w, _p, t) => t('home.event.claimed', { who: w }),
  promoted: (_w, _p, t) => t('home.event.promoted'),
  blocked: (_w, p, t) =>
    typeof p.reason === 'string' && p.reason && p.reason !== 'initial_status'
      ? t('home.event.blockedWith', { reason: stripSignal(p.reason).slice(0, 90) })
      : t('home.event.blocked'),
  unblocked: (_w, _p, t) => t('home.event.unblocked'),
  review_requested: (w, _p, t) => t('home.event.reviewRequested', { who: w }),
  changes_requested: (_w, _p, t) => t('home.event.changesRequested'),
  completed: (w, _p, t) => t('home.event.completed', { who: w }),
  commented: (_w, p, t) => (typeof p.author === 'string' ? t('home.event.commentedBy', { author: p.author }) : t('home.event.commented')),
  crashed: (_w, _p, t) => t('home.event.crashed'),
  timed_out: (_w, _p, t) => t('home.event.timedOut'),
  gave_up: (_w, _p, t) => t('home.event.gaveUp'),
  archived: (_w, _p, t) => t('home.event.archived')
}

/** The card's events as a short, readable timeline (heartbeats and worker bookkeeping skipped). */
export function timelineOf(events: TaskDetail['events'], nameOf: (n: string) => string, t: TFunction, lang: Lang): { id: number; time: string; text: string }[] {
  const evs = Array.isArray(events) ? events : []
  const today = new Date().toDateString()
  const out: { id: number; time: string; text: string }[] = []
  for (const e of evs) {
    const fn = EVENT_TEXT[e.kind]
    if (!fn) continue
    const p = (e.payload && typeof e.payload === 'object' ? e.payload : {}) as Record<string, unknown>
    const who = typeof p.assignee === 'string' ? nameOf(p.assignee) : typeof p.profile === 'string' ? nameOf(p.profile) : t('home.detail.botCap')
    const d = e.created_at ? new Date(e.created_at * 1000) : null
    const time = !d ? '' : d.toDateString() === today ? formatTime(d, lang) : formatDate(d, lang, 'monthDay')
    out.push({ id: e.id, time, text: fn(who, p, t) })
  }
  return out.slice(-10)
}

/** The engine-down item's buttons (Mac only: engine control is denied for the phone). */
function EngineActions() {
  const { t } = useT()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const act = async (fn: () => Promise<void>) => {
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
    <section className="th-msg" aria-label={t('inbox.title.engineDown')}>
      {error && <p className="login-error" role="alert">{error}</p>}
      <div className="dt-actions">
        <button type="button" className="btn-outline" disabled={busy} onClick={() => void act(() => window.nisso.engineOpenLogs())}>
          {t('engine.item.openLogs')}
        </button>
        <button type="button" className="btn-outline" disabled={busy} onClick={() => void act(() => window.nisso.engineRestart())}>
          {t('engine.item.restart')}
        </button>
      </div>
    </section>
  )
}

/** Briefs longer than this start folded. */
const BRIEF_FOLD = 420

function ThreadMessage({ m, nameOf, brief }: { m: ThreadMsg; nameOf: (p: string) => string; brief?: boolean }) {
  const { t } = useT()
  const [open, setOpen] = useState(false)
  const who = m.mine ? t('home.thread.you') : nameOf(m.author) || m.author
  const folded = !!brief && !open && m.text.length > BRIEF_FOLD
  return (
    <div className={brief ? 'th-tmsg th-brief' : m.mine ? 'th-tmsg th-tmsg-me' : 'th-tmsg'}>
      <div className="th-tmsg-head">
        {m.mine ? (
          <span className="th-tav th-tav-me" aria-hidden="true">{t('home.thread.you')}</span>
        ) : (
          <BotAvatar profile={m.author} label={who} size={20} />
        )}
        <span className="th-tmsg-name">{brief ? (m.mine ? t('home.thread.yourTask') : t('home.thread.assigned', { who })) : who}</span>
        {m.label && <span className="th-tmsg-label">{m.label}</span>}
        {m.at > 0 && <time className="th-tmsg-time" title={fullTime(m.at)}>{messageTime(m.at)}</time>}
      </div>
      <div className={folded ? 'th-tmsg-body th-folded' : 'th-tmsg-body'}>
        <Markdown>{linkifyPaths(m.text)}</Markdown>
      </div>
      {brief && m.text.length > BRIEF_FOLD && (
        <button type="button" className="th-fold" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? t('home.thread.less') : t('home.thread.full')}
        </button>
      )}
    </div>
  )
}

export function ItemDetail({ item, task, onClose, onTitle, onSent, resolved = false, onDiscussingChange, header }: Props) {
  const pane = useOptionalPaneHost()
  const { t, i18n } = useT()
  const lang = i18n.language as Lang
  const nav = useNav()
  const bots = useBots()
  const nameOf = botNamesOf(bots)
  const board = item?.board ?? task?.board
  const taskId = item?.taskId ?? task?.taskId
  const [detail, setDetail] = useState<TaskDetail | null>(null)
  const [taskItem, setTaskItem] = useState<InboxItem | null>(null)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [unavailable, setUnavailable] = useState(false)
  const [sent, setSent] = useState<string | null>(null)
  const [discussing, setDiscussing] = useState(false)
  // A guest approved here: the item has left the inbox, its result is still to be read.
  const [joining, setJoining] = useState(false)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  const onDiscussingRef = useRef(onDiscussingChange)
  onDiscussingRef.current = onDiscussingChange
  // A question's card has a conversation, whose last reply is still to be read when the decision closes it, or unsent words.
  const [keeping, setKeeping] = useState(false)
  useEffect(() => {
    onDiscussingRef.current?.(discussing || joining || keeping)
  }, [discussing, joining, keeping])
  useEffect(() => {
    if (!sent) return
    const timer = setTimeout(() => onCloseRef.current(), SENT_MS)
    return () => clearTimeout(timer)
  }, [sent])

  useEffect(() => {
    if (!board || !taskId) return
    let live = true
    window.nisso
      .taskDetail(board, taskId)
      .then((d) => live && (setDetail(d), setUnavailable(false)))
      .catch(() => live && setUnavailable(true))
    return () => {
      live = false
    }
  }, [board, taskId])

  // Task mode: the matching inbox item (if any) carries the actionable key.
  useEffect(() => {
    if (item || !task || detail?.task.status !== 'review') return
    let live = true
    window.nisso
      .inbox()
      .then((all) => live && setTaskItem((all ?? []).find((i) => i.key === `kanban:${task.board}:${task.taskId}`) ?? null))
      .catch(() => {})
    return () => {
      live = false
    }
  }, [item, task, detail?.task.status])

  const loadedTitle = detail?.task.title
  useEffect(() => {
    if (!item && loadedTitle) onTitle?.(loadedTitle)
  }, [item, loadedTitle, onTitle])

  const target = item ?? taskItem
  // Why the task is blocked / what the bot asks: the latest block event's reason (not a creation-time gate).
  const blockReason = (() => {
    const evs = Array.isArray(detail?.events) ? (detail!.events as { kind?: unknown; payload?: { reason?: unknown } | null }[]) : []
    for (let i = evs.length - 1; i >= 0; i--) {
      const e = evs[i]
      if (e?.kind !== 'blocked' && e?.kind !== 'block_loop_detected') continue
      const r = e.payload?.reason
      return typeof r === 'string' && r && r !== 'initial_status' ? r : null
    }
    return null
  })()
  const isBlocked = target?.kind === 'blocked'
  const isApproval = target?.kind === 'approval'
  // Also one that is answered by now: its card stays the same.
  const isAsked = !!target && isQuestion({ ...target, closed: undefined })
  const isOver = resolved || !!target?.closed
  const actions = target && !resolved ? actionsForItem(target) : []
  const title = item ? itemTitle(item, t) : (detail?.task.title ?? '')
  const isProposal = item?.kind === 'project'
  const body = isProposal ? undefined : detail?.task.latest_summary || detail?.task.result || (item && !item.request?.asked ? itemSummary(item, t) : undefined)
  const signal = normalizeSignal(item?.signal) ?? parseSignal(blockReason ?? undefined)
  const shownReason = blockReason ? stripSignal(blockReason) : null
  const isCronItem = !!item && (!!item.jobId || item.kind === 'cron' || item.who === 'cron')
  // Cron output starts with a "# Cron Job: <name>" header the source line already says.
  const shownBody = body ? stripSignal(isCronItem ? body.replace(/^\s*#\s*Cron Job:.*$/m, '').trim() : body) : body
  const when = item?.at ?? detail?.task.completed_at ?? detail?.task.created_at

  // cron: only a real session id has a transcript (chat-approval sessions open through Discuss).
  const transcriptId = item?.kind === 'cron' && item.runId && !item.runId.startsWith('cron_output:') ? item.runId : null
  const openSession = (id: string, profile?: string) => {
    nav.openSession(id, profile)
    onClose()
  }

  const sentMessage = (): string =>
    t('home.detail.sentWorking', { name: item?.guest?.bot || nameOf(item?.who ?? detail?.task.assignee ?? target?.who ?? '') || t('home.detail.botLower') })

  async function run(fn: () => Promise<void>, confirm = false) {
    if (pending) return
    setPending(true)
    setError(null)
    try {
      await fn()
      if (confirm) {
        const message = sentMessage()
        if (onSent) {
          onSent(message)
          onClose()
        } else setSent(message)
        return
      }
      onClose()
    } catch (e) {
      setError(errorText(e))
    } finally {
      setPending(false)
    }
  }

  const isTodoItem = !!target && isTodo(target)
  const isCron = isCronItem
  const assignee = detail?.task.assignee ?? ''
  const guest = target?.guest
  const sender = guest ? guest.bot : target ? senderOf(target, nameOf) : nameOf(assignee) || assignee || t('home.detail.botCap')
  const botProfile = target?.who ?? assignee
  const reason = target ? reasonOf(target) : (detail ? t(statusChipForTask(detail.task.status)?.labelKey ?? '') : null) ?? ''
  const links = linksIn(shownBody ?? '', t)
  const timeline = timelineOf(detail?.events, nameOf, t, lang)
  // A kanban task reads as a conversation: what was asked, then every hand-off, comment and question in order.
  const thread = detail && board && taskId ? taskThread(detail) : null
  const threadMode = !!thread && (!!thread.brief || thread.messages.length > 0)
  const behalf = target ? onBehalfOf(target, nameOf) : null
  const isJoin = target?.kind === 'guest-join'
  const hasDecision = !!target && !resolved && actions.length > 0 && !((isJoin || isProposal) && header)
  const canDiscuss = !!target && !isAsked && canDiscussItem(target) && !guest && !discussing && !resolved
  const discussButton = canDiscuss && (
    <button type="button" className="btn-ghost th-discuss" disabled={pending} onClick={() => setDiscussing(true)}>
      <MessageSquare size={14} strokeWidth={1.8} aria-hidden="true" />
      {t('home.detail.discuss')}
    </button>
  )
  // Their page is in the settings, which the phone does not have.
  const guestId = guest?.id
  const guestButton = guestId && isOnMac() && (
    <button
      type="button"
      className="btn-ghost"
      onClick={() => {
        openGuest(guestId)
        openSettings(nav, 'sharing')
        onClose()
      }}
    >
      {t('sharing.card.page', { guest: guest.name })}
    </button>
  )
  const hasImages = !!board && !!detail?.attachments.some((a) => a.content_type?.startsWith('image/'))
  const askText = blockReason ? null : target?.kind === 'ask' && target.ask?.question ? target.ask.question : null
  // The question, the summary and the block reason are often the same text: each distinct paragraph shows once.
  const seenText = new Set<string>()
  const once = (s: string | null | undefined): string | null => {
    const k = s?.trim()
    if (!k || seenText.has(k)) return null
    seenText.add(k)
    return s as string
  }
  // On a question's card it comes first, and the rest is background. The item is newer than the loaded task.
  const asked = isAsked && target ? stripSignal(target.ask?.question || target.summary || shownReason || title).trim() : ''
  once(asked)
  // In the conversation the reason and the summary are messages of their own.
  const reasonText = threadMode || isAsked ? null : once(shownReason)
  const questionText = once(askText)
  const bodyText = threadMode || (isAsked && target?.ask) ? null : once(shownBody)
  // A message with no text of its own (a bare approval, a stuck task) says its title in the body.
  const subjectText = header && !isAsked && !isProposal && !threadMode && !reasonText && !questionText && !bodyText && !signal && !(target?.kind === 'stuck' && target.stuck) ? once(title) : null
  const showBody = !!bodyText || links.length > 0 || hasImages
  const stuckDetail = target?.kind === 'stuck' && target.stuck ? target.stuck : null
  const showComments = !threadMode && !!detail && detail.comments.length > 0
  const threadMessages = (thread?.messages ?? []).filter((m) => !isAsked || m.text !== asked)
  const hasThread = threadMode && (!!thread?.brief || threadMessages.length > 0)
  const hasMore = showComments || timeline.length > 0 || (isAsked && hasThread)
  const sentTo = (m: string) => {
    const message = m === t('home.answer.sent') ? sentMessage() : m
    if (onSent) {
      onSent(message)
      onClose()
    } else setSent(message)
  }
  // The thread this message belongs to (task / job / session title), shown under the sender in the
  // conversation view; the pane-tab view has it as its heading already.
  const threadTitle = !header ? '' : target?.kind === 'ask' ? (target.ask?.taskId ? (detail?.task.title ?? '') : '') : target ? subjectOf(target) : ''
  const sourceText = guest ? `${t('sharing.card.behalf', { guest: guest.name })} · ${guest.bot}` : [threadTitle && !seenText.has(threadTitle.trim()) ? threadTitle : '', behalf ?? ''].filter(Boolean).join(' · ')
  const source =
    sourceText && transcriptId ? (
      <button type="button" className="th-where" title={t('home.detail.openTranscript')} onClick={() => openSession(transcriptId)}>{sourceText}</button>
    ) : sourceText ? (
      <span className="th-where-text">{sourceText}</span>
    ) : null
  const closedLabel = target?.closed ? t(CLOSED_LABEL_KEY[target.closed.reason]) : t('home.detail.closed')
  const showInfoDone = !!target && !resolved && actions.includes('read') && !isTodoItem
  const hasDock = isAsked ? !header && !isOver : hasDecision || canDiscuss || !!guestButton || !!transcriptId || !!error || (resolved && !joining) || showInfoDone

  const threadBlock = hasThread && thread && (
    <PaneLinks codePaths openFile={nav.openFile}>
      <div className="th-thread" aria-label={t('home.detail.threadLabel')}>
        {thread.brief && <ThreadMessage m={thread.brief} nameOf={nameOf} brief />}
        {threadMessages.map((m) => (
          <ThreadMessage key={m.id} m={m} nameOf={nameOf} />
        ))}
      </div>
    </PaneLinks>
  )
  const previous = target?.reply && (
    <p className="dt-prev">
      {isButtonReply(target.reply.previous) ? t('home.detail.previousReplyButton') : t('home.detail.previousReply', { text: target.reply.previous })}
    </p>
  )
  const texts = (
    <div className="th-text">
      {signal && <p className="detail-signal"><strong>{signalLine(signal)}</strong></p>}
      {stuckDetail && (
        <div className="th-stuck" aria-label={t('home.detail.stuckReason')} role="group">
          <p className="detail-signal">
            {STUCK_KIND_KEY[stuckDetail.kind] ? (
              <><strong>{t(STUCK_KIND_KEY[stuckDetail.kind])}</strong> · {SEVERITY_KEY[stuckDetail.severity] ? t(SEVERITY_KEY[stuckDetail.severity]) : stuckDetail.severity}</>
            ) : (
              <strong>{stuckDetail.severity === 'warning' ? t('home.detail.warning') : t('home.detail.noProgress')}</strong>
            )}
          </p>
          {stuckDetail.detail && <Markdown>{stuckDetail.detail}</Markdown>}
          {stuckDetail.more > 0 && <p className="muted-line">{t('home.detail.moreSignals', { count: stuckDetail.more })}</p>}
        </div>
      )}
      {stuckDetail?.tasks && stuckDetail.tasks.length > 0 && !resolved && <StrandedTasks tasks={stuckDetail.tasks} nameOf={nameOf} />}
      {target?.kind === 'cronMissed' && target.cronMissed && (
        <p className="muted-line">{t('inbox.cronMissed.due', { time: `${formatDate(new Date(target.cronMissed.due), lang, 'shortMonth')} ${formatTime(new Date(target.cronMissed.due), lang)}` })}</p>
      )}
      {reasonText && <Markdown>{reasonText}</Markdown>}
      {questionText && <Markdown>{questionText}</Markdown>}
      {isProposal && item.proposal && <ProposalCard key={item.proposal} id={item.proposal} profile={item.who} />}
      {subjectText && !guest && <Markdown>{subjectText}</Markdown>}
      {showBody && (
        <>
          {/* What a guest's bot says it is about to do is shown as it is. */}
          {bodyText && (guest ? <p className="sh-plain">{bodyText}</p> : <Markdown>{bodyText}</Markdown>)}
          {links.length > 0 && (
            <dl className="dt-kv">
              {links.map((l) => (
                <Fragment key={l.label}>
                  <dt>{l.label}</dt>
                  <dd>
                    <button type="button" className="dt-link" onClick={() => void window.nisso.openExternal(l.url)}>
                      {l.text}
                    </button>
                  </dd>
                </Fragment>
              ))}
            </dl>
          )}
          {board && detail?.attachments.map((a) =>
            a.content_type?.startsWith('image/') ? <Attachment key={a.id} board={board} id={a.id} name={a.filename} /> : null
          )}
        </>
      )}
    </div>
  )
  const more = hasMore && (
    <details className="th-more">
      <summary>{t('home.detail.details')}</summary>
      {isAsked && threadBlock}
      {showComments && detail && (
        <section className="dt-card" aria-label={t('home.detail.comments')}>
          <h3 className="dt-h">{t('home.detail.comments')}</h3>
          <div className="dt-comments">
            {detail.comments.map((c) => (
              <div key={c.id} className="comment">
                <div className="row-sub">{c.author} · {relativeTime(c.created_at)}</div>
                <Markdown>{c.body}</Markdown>
              </div>
            ))}
          </div>
        </section>
      )}
      {timeline.length > 0 && (
        <section className="dt-card" aria-label={t('home.detail.history')}>
          <h3 className="dt-h">{t('home.detail.history')}</h3>
          <ol className="dt-tl">
            {timeline.map((tl) => (
              <li key={tl.id}>
                <time>{tl.time}</time>
                <span>{tl.text}</span>
              </li>
            ))}
          </ol>
        </section>
      )}
    </details>
  )

  return (
    <div className={`detail dt th${header ? ' th-conv' : ''}${isAsked ? ' th-asked' : ''}`}>
      {header}
      {/* A question asked without a block has its own first line as the title. */}
      {!header && !(isAsked && target?.ask) && <h2 className="th-title">{title}</h2>}
      {unavailable && !detail && !item && <p className="muted-line">{t('common.unavailable')}</p>}
      {sent && <p className="dt-sent" role="status">{sent}</p>}
      <section className="th-msg" aria-label={t('home.detail.botMessage')}>
        <div className="th-head">
          {isCron ? (
            <span className="th-av th-av-sys" aria-hidden="true"><Clock size={16} strokeWidth={1.7} /></span>
          ) : isJoin ? (
            <span className="th-av th-av-sys" aria-hidden="true"><UserPlus size={16} strokeWidth={1.7} /></span>
          ) : target?.kind === 'engine' || target?.kind === 'homebase' ? (
            <span className="th-av th-av-sys" aria-hidden="true"><Cpu size={16} strokeWidth={1.7} /></span>
          ) : target?.kind === 'notice' ? (
            <span className="th-av th-av-sys" aria-hidden="true"><Info size={16} strokeWidth={1.7} /></span>
          ) : (
            <BotAvatar profile={botProfile} label={sender} size={32} />
          )}
          <div className="th-head-main">
            <div className="th-who">
              <span className="th-name">{sender}</span>
              {reason && <span className="th-reason">{reason}</span>}
              <time className="th-time" title={when ? fullTime(when) : undefined}>{when ? messageTime(when) : ''}</time>
            </div>
            {source && <div className="th-source">{source}</div>}
          </div>
        </div>
        {!isAsked && threadBlock}
        {!isAsked && previous}
        {isAsked && target ? (
          <QuestionCard item={target} title={title} question={asked} nameOf={nameOf} onDone={sentTo} over={isOver ? closedLabel : undefined} onKeep={setKeeping}>
            {previous}
            {showBody && texts}
            {more}
          </QuestionCard>
        ) : (
          texts
        )}
      </section>
      {target?.kind === 'skill' && target.skill && !resolved && (
        <SkillLearnedCard
          skill={{ name: target.skill.name, created: target.skill.action === 'created' }}
          profile={target.who}
          botName={nameOf(target.who)}
        />
      )}
      {target?.kind === 'app' && target.app && (isOnMac() || isVpsView()) && (
        <section className="th-msg" aria-label={t('home.status.publishedApp')}>
          <button type="button" className="btn-outline" onClick={() => void (isVpsView() ? pane?.open({ kind: 'url', url: serverAppUrl(target.app!.slug), title: target.app!.title }) : window.nisso.appsOpen(target.app!.slug, target.app!.version))}>
            {t('home.detail.open')}
          </button>
        </section>
      )}
      {target && isJoin && (!resolved || joining) && <GuestJoin item={target} onApproving={setJoining} onRefused={() => sentTo(t('sharing.join.refused'))} onClose={onClose} />}
      {target?.kind === 'engine' && !resolved && isOnMac() && <EngineActions />}
      {discussing && target && (
        <DiscussionPanel itemKey={target.key} title={title} nameOf={guest ? () => sender : nameOf} tall={!!guest} onClose={() => setDiscussing(false)} />
      )}
      {!isAsked && more}
      {hasDock && (
        <section className="th-dock" aria-label={t('home.detail.yourReply')}>
          {resolved && <p className="th-closed"><Check size={14} strokeWidth={2} aria-hidden="true" /> {closedLabel}</p>}
          {error && <p className="login-error" role="alert">{error}</p>}
          {guest && !resolved && isTodoItem && <p className="ia-note">{t('sharing.card.only', { guest: guest.name })}</p>}
          {/* A guest's request that is open in the chat is answered there. */}
          {target && !resolved && isTodoItem && !(guest && discussing) && <InlineAnswer item={target} hideClose={!!header} onOpen={() => setDiscussing(true)} onDone={sentTo} />}
          {(transcriptId || (!header && target && !resolved && isTodoItem) || discussButton || guestButton || showInfoDone) && (
            <div className="dt-actions th-dock-row">
              {showInfoDone && (
                <button type="button" className="btn-outline" disabled={pending} title={header ? t('home.row.doneHint') : undefined} onClick={() => run(() => window.nisso.markRead(target!.key))}>{t('home.answer.done')}</button>
              )}
              {discussButton}
              {guestButton}
              {transcriptId && (
                <button type="button" className="btn-outline" onClick={() => openSession(transcriptId)}>{t('home.detail.openTranscript')}</button>
              )}
              {!header && target && !resolved && isTodoItem && <SnoozeMenu item={target} onDone={onClose} />}
            </div>
          )}
        </section>
      )}
    </div>
  )
}
