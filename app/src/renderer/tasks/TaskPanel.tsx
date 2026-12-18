import { Check, X } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { TaskDetail, TaskPatch } from '../../shared/home'
import type { Lang } from '../../shared/i18n'
import { useBotNames } from '../hooks/useBotNames'
import { useT } from '../i18n/I18nProvider'
import { Attachment } from '../home/ItemDetail'
import { columnLabel } from '../kanban/Board'
import { Markdown } from '../ui/Markdown'
import { botColor } from '../ui/botColor'
import { errorText } from '../ui/errorText'
import { relativeTime } from '../ui/relativeTime'
import { shortStamp } from './taskMeta'
import './tasks.css'

const STATUSES = ['triage', 'todo', 'scheduled', 'ready', 'running', 'blocked', 'review', 'done']


function blockReasonOf(events: TaskDetail['events']): string | null {
  const evs = Array.isArray(events) ? events : []
  for (let i = evs.length - 1; i >= 0; i--) {
    const e = evs[i]
    if (e?.kind !== 'blocked' && e?.kind !== 'block_loop_detected') continue
    const r = (e.payload as { reason?: unknown } | null | undefined)?.reason
    return typeof r === 'string' && r && r !== 'initial_status' ? r : null
  }
  return null
}

function payloadText(p: unknown): string {
  if (p == null) return ''
  if (typeof p === 'string') return p
  try {
    return JSON.stringify(p)
  } catch {
    return ''
  }
}

function Field({ label, note, children }: { label: string; note?: string; children: React.ReactNode }) {
  return (
    <div className="tp-field">
      <span className="tp-label">{label}</span>
      <span className="tp-value">{children}</span>
      {note && <span className="tp-note">{note}</span>}
    </div>
  )
}

function Section({ label, action, children }: { label: string; action?: React.ReactNode; children: React.ReactNode }) {
  return (
    <section className="tp-section">
      <div className="tp-section-row">
        <h4 className="tp-section-head">{label}</h4>
        {action}
      </div>
      {children}
    </section>
  )
}

/** How a conversation's work on the card ended, when it has nothing of its own to say (nisso_board.py, close_turn_cards). */
const ENDED_KEYS: Record<string, string> = { stopped: 'tasks.panel.ended.stopped', failed: 'tasks.panel.ended.failed', interrupted: 'tasks.panel.ended.interrupted' }

/** Run outcome to a glyph + tone for the Runs rows. */
function runMark(r: { outcome?: string | null; status?: string; error?: string | null }): { glyph: string; tone: 'ok' | 'bad' | 'run' } {
  const v = `${r.outcome ?? ''} ${r.status ?? ''}`
  if (r.error || /fail|error|block|crash|timeout|stopped|interrupted|hiba|elakad/i.test(v)) return { glyph: '✗', tone: 'bad' }
  if (/run|fut|progress/i.test(v)) return { glyph: '…', tone: 'run' }
  return { glyph: '✓', tone: 'ok' }
}

export function Ava({ name, label, size }: { name: string; label?: string; size: 16 | 20 }) {
  return (
    <span className={`tp-ava tp-ava-${size}`} style={{ background: botColor(name) }} aria-hidden="true">
      {[...(label ?? name)][0]?.toUpperCase()}
    </span>
  )
}

export interface TaskPanelProps {
  /** Board slug of the task (shown as the second half of the sub line). */
  board: string
  taskId: string
  /** The × button (and, in the host, Esc). */
  onClose: () => void
  /** Called after a successful write so the host (board, list, chat panel) can reload. */
  onChanged?: () => void
  /** Bumped by the host when the task may have changed behind the panel's back (a drag & drop). */
  refreshKey?: number
}

/**
 * The task sheet shared by the Tasks page (side panel) and the chat panel: title (inline edit), id chip, the
 * "needs you" banner, the fields card, description / result / attachments / linked cards / runs / event log /
 * comments, all editable in place. It fills the height of its container (380 px wide in both hosts) and scrolls its
 * body; the host owns the surrounding `<aside aria-label="Task details">`, Esc-to-close and focus return.
 */
export function TaskPanel({ board, taskId, onClose, onChanged, refreshKey }: TaskPanelProps) {
  const { t, i18n } = useT()
  const lang = i18n.language as Lang
  const [detail, setDetail] = useState<TaskDetail | null>(null)
  const [unavailable, setUnavailable] = useState(false)
  const [assignees, setAssignees] = useState<string[]>([])
  const [error, setError] = useState<string | null>(null)
  const [pending, setPending] = useState(false)
  const [copied, setCopied] = useState(false)
  const [editTitle, setEditTitle] = useState<string | null>(null)
  const [editBody, setEditBody] = useState<string | null>(null)
  const [priority, setPriority] = useState('')
  const [comment, setComment] = useState('')
  const [logOpen, setLogOpen] = useState(false)
  const nameOf = useBotNames()
  const seq = useRef(0)
  const busy = useRef(false)
  const root = useRef<HTMLDivElement>(null)
  const priorityDirty = useRef(false)
  const cancelTitle = useRef(false)

  const load = useCallback(async () => {
    const my = ++seq.current
    try {
      const d = await window.nisso.taskDetail(board, taskId)
      if (my !== seq.current) return
      setDetail(d)
      setUnavailable(false)
      if (!priorityDirty.current) setPriority(d.task.priority == null ? '' : String(d.task.priority))
    } catch {
      if (my === seq.current) setUnavailable(true)
    }
  }, [board, taskId])

  useEffect(() => {
    setDetail(null)
    setEditTitle(null)
    setEditBody(null)
    setComment('')
    setLogOpen(false)
    setError(null)
    priorityDirty.current = false
    void load()
  }, [load])

  // The panel takes focus when it opens.
  useEffect(() => {
    root.current?.focus()
  }, [board, taskId])

  const firstRefresh = useRef(true)
  useEffect(() => {
    if (firstRefresh.current) {
      firstRefresh.current = false
      return
    }
    void load()
  }, [refreshKey, load])

  useEffect(() => {
    let live = true
    window.nisso
      .assignees(board)
      .then((a) => live && setAssignees(a))
      .catch(() => {})
    return () => {
      live = false
    }
  }, [board])

  useEffect(
    () =>
      window.nisso.onBoardChanged((slug) => {
        if (slug === board) void load()
      }),
    [board, load]
  )

  /** Runs one write, reloads the sheet and tells the board. Returns whether it worked. */
  async function write(fn: () => Promise<unknown>): Promise<boolean> {
    if (busy.current) return false
    busy.current = true
    setPending(true)
    setError(null)
    try {
      await fn()
      await load()
      onChanged?.()
      return true
    } catch (e) {
      setError(errorText(e))
      void load()
      return false
    } finally {
      busy.current = false
      setPending(false)
    }
  }

  const patch = (p: TaskPatch) => write(() => window.nisso.updateTask(board, taskId, p))

  async function saveTitle() {
    if (busy.current || cancelTitle.current) return
    const v = (editTitle ?? '').trim()
    if (!v || v === detail?.task.title) return setEditTitle(null)
    if (await patch({ title: v })) setEditTitle(null)
  }

  async function saveBody() {
    if (editBody === null) return
    if (editBody === (detail?.task.body ?? '')) return setEditBody(null)
    if (await patch({ body: editBody })) setEditBody(null)
  }

  async function commitPriority() {
    priorityDirty.current = false
    const n = Number(priority)
    if (priority.trim() === '' || !Number.isInteger(n)) return setPriority(detail?.task.priority == null ? '' : String(detail.task.priority))
    if (n !== detail?.task.priority) await patch({ priority: n })
  }

  async function send() {
    const text = comment.trim()
    if (!text) return
    if (await write(() => window.nisso.commentTask(board, taskId, text))) setComment('')
  }

  function copyId() {
    void Promise.resolve(window.nisso.copyText(taskId))
      .then(() => {
        setCopied(true)
        setTimeout(() => setCopied(false), 1500)
      })
      .catch(() => undefined)
  }

  const tk = detail?.task
  const blockReason = blockReasonOf(detail?.events)
  const assigneeOptions = tk?.assignee && !assignees.includes(tk.assignee) ? [tk.assignee, ...assignees] : assignees
  const events = Array.isArray(detail?.events) ? detail!.events! : []
  const runs = Array.isArray(detail?.runs) ? detail!.runs! : []
  const links = detail?.link_tasks ?? []
  const parents = new Set(detail?.links?.parents ?? [])
  const nowMs = Date.now()
  const date = (ts?: number | null) => (ts ? shortStamp(ts, nowMs, t, lang) : '')

  return (
    <div className="tp" ref={root} tabIndex={-1}>
      <div className="tp-head">
        <div className="tp-head-main">
          {tk &&
            (editTitle === null ? (
              <h3 className="tp-title">
                <button type="button" className="tp-title-btn" title={t('tasks.panel.editTitle')} onClick={() => setEditTitle(tk.title)}>
                  {tk.title}
                </button>
              </h3>
            ) : (
              <input
                className="tp-input tp-title-input"
                aria-label={t('tasks.panel.titleLabel')}
                autoFocus
                value={editTitle}
                disabled={pending}
                onChange={(e) => setEditTitle(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void saveTitle()
                  if (e.key === 'Escape') {
                    cancelTitle.current = true
                    setEditTitle(null)
                    setTimeout(() => (cancelTitle.current = false), 0)
                  }
                }}
                onBlur={() => void saveTitle()}
              />
            ))}
          {tk && (
            <span className="tp-sub">
              {tk.assignee && <Ava name={tk.assignee} label={nameOf(tk.assignee)} size={16} />}
              {tk.assignee ? nameOf(tk.assignee) : t('tasks.panel.noAssignee')} · {board}
            </span>
          )}
        </div>
        <button type="button" className="tp-id" aria-label={t('tasks.panel.copyId')} title={t('tasks.panel.copyId')} onClick={copyId}>
          {copied ? (
            <>
              <Check size={11} strokeWidth={1.8} aria-hidden="true" />
              <span className="tp-copied">{t('tasks.panel.copied')}</span>
            </>
          ) : (
            <span className="tp-mono">{taskId}</span>
          )}
        </button>
        <button type="button" className="tp-close" aria-label={t('common.close')} title={t('common.close')} onClick={onClose}>
          <X size={12} strokeWidth={1.5} />
        </button>
      </div>
      <div className="tp-body">
        {unavailable && !detail && <p className="muted-line">{t('common.unavailable')}</p>}
        {error && <p className="login-error" role="alert">{error}</p>}
        {tk && (
          <>
            {tk.status === 'review' && (
              <div className="tp-callout tp-callout-warn tp-need">
                <span>{t('tasks.panel.reviewNeed')}</span>
                <button type="button" className="tp-done" disabled={pending} onClick={() => void patch({ status: 'done' })}>{t('tasks.panel.markDone')}</button>
              </div>
            )}
            {blockReason ? (
              <div className="tp-callout tp-callout-bad">
                <b>{t('tasks.panel.blockReason')}</b>
                <Markdown>{blockReason}</Markdown>
              </div>
            ) : null}

            <div className="tp-fields">
              <Field label={t('tasks.panel.status')} note={tk.status === 'running' ? t('tasks.panel.statusLocked') : undefined}>
                <span className={tk.status === 'running' ? 'tp-chip tp-chip-off' : 'tp-chip'}>
                  <select
                    className="tp-select tp-status"
                    aria-label={t('tasks.panel.status')}
                    value={tk.status}
                    disabled={pending || tk.status === 'running'}
                    onChange={(e) => void patch({ status: e.target.value })}
                  >
                    {STATUSES.filter((s) => s !== 'running' || tk.status === 'running').map((s) => (
                      <option key={s} value={s}>{columnLabel(s, t)}</option>
                    ))}
                    {!STATUSES.includes(tk.status) && <option value={tk.status}>{tk.status}</option>}
                  </select>
                </span>
              </Field>
              <Field label={t('tasks.panel.assignee')}>
                <span className="tp-chip">
                  <select
                    className="tp-select"
                    aria-label={t('tasks.panel.assignee')}
                    value={tk.assignee ?? ''}
                    disabled={pending}
                    onChange={(e) => void patch({ assignee: e.target.value })}
                  >
                    <option value="">{t('tasks.panel.none')}</option>
                    {assigneeOptions.map((a) => (
                      <option key={a} value={a}>{nameOf(a)}</option>
                    ))}
                  </select>
                </span>
              </Field>
              <Field label={t('tasks.panel.priority')}>
                <input
                  className="tp-input tp-priority"
                  type="number"
                  step={1}
                  aria-label={t('tasks.panel.priority')}
                  value={priority}
                  disabled={pending}
                  onChange={(e) => {
                    priorityDirty.current = true
                    setPriority(e.target.value)
                  }}
                  onBlur={() => void commitPriority()}
                  onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
                />
              </Field>
              <Field label={t('tasks.panel.created')}><span className="tp-text">{date(tk.created_at) || '–'}</span></Field>
              <Field label={t('tasks.panel.started')}><span className="tp-text">{date(tk.started_at) || '–'}</span></Field>
              <Field label={t('tasks.panel.completed')}><span className="tp-text">{date(tk.completed_at) || '–'}</span></Field>
              {tk.branch_name ? <Field label="Branch"><span className="tp-text">{tk.branch_name}</span></Field> : null}
              {tk.workspace_path ? <Field label={t('tasks.panel.workspace')}><span className="tp-text">{tk.workspace_path}</span></Field> : null}
            </div>

            <Section
              label={t('tasks.panel.description')}
              action={
                editBody === null ? (
                  <button type="button" className="tp-link-btn" aria-label={t('tasks.panel.editDescription')} onClick={() => setEditBody(tk.body ?? '')}>
                    {t('tasks.panel.edit')}
                  </button>
                ) : null
              }
            >
              {editBody === null ? (
                tk.body ? <div className="tp-md"><Markdown>{tk.body}</Markdown></div> : <p className="tp-empty">{t('tasks.panel.noDescription')}</p>
              ) : (
                <>
                  <textarea
                    className="tp-textarea"
                    rows={8}
                    aria-label={t('tasks.panel.description')}
                    value={editBody}
                    disabled={pending}
                    onChange={(e) => setEditBody(e.target.value)}
                    onKeyDown={(e) => e.key === 'Escape' && setEditBody(null)}
                  />
                  <div className="tp-actions">
                    <button type="button" className="btn" disabled={pending} onClick={() => void saveBody()}>{t('common.save')}</button>
                    <button type="button" className="btn-ghost" disabled={pending} onClick={() => setEditBody(null)}>{t('common.cancel')}</button>
                  </div>
                </>
              )}
            </Section>

            {tk.result ? <Section label={t('tasks.panel.result')}><div className="tp-result"><Markdown>{tk.result}</Markdown></div></Section> : null}
            {tk.latest_summary && tk.latest_summary !== tk.result && tk.latest_summary.trim() !== blockReason?.trim() ? (
              <Section label={t('tasks.panel.latestSummary')}><div className="tp-md"><Markdown>{tk.latest_summary}</Markdown></div></Section>
            ) : null}
            {tk.last_failure_error ? (
              <div className="tp-callout tp-callout-bad">
                <b>{t('tasks.panel.lastError')}</b>
                <Markdown>{tk.last_failure_error}</Markdown>
              </div>
            ) : null}

            {detail && detail.attachments.length > 0 && (
              <Section label={t('tasks.panel.attachments')}>
                {detail.attachments.map((a) => (
                  <span key={a.id} className="tp-attach">
                    {a.content_type?.startsWith('image/') && <Attachment board={board} id={a.id} name={a.filename} />}
                    <span>{a.filename}</span>
                  </span>
                ))}
              </Section>
            )}

            {links.length > 0 && (
              <Section label={t('tasks.panel.linkedCards')}>
                <ul className="tp-links">
                  {links.map((l) => (
                    <li key={l.id} title={l.status ? `${l.id} · ${columnLabel(l.status, t)}` : l.id}>
                      <span className="tp-link-rel">{parents.has(l.id) ? t('tasks.panel.predecessor') : t('tasks.panel.successor')}: </span>
                      <span className="tp-link">{l.title ?? l.id}</span>
                    </li>
                  ))}
                </ul>
              </Section>
            )}

            {runs.length > 0 && (
              <Section label={t('tasks.panel.runs', { count: runs.length })}>
                <ul className="tp-runs">
                  {runs.map((r) => {
                    const m = runMark(r)
                    return (
                      <li key={r.id}>
                        <span className={`tp-run-g tp-run-${m.tone}`} aria-hidden="true">{m.glyph}</span>
                        <span className="tp-run-t">
                          <span>{r.summary || (r.outcome && ENDED_KEYS[r.outcome] ? t(ENDED_KEYS[r.outcome]) : r.outcome) || r.status || ''}</span>
                          {r.profile ? <span className="tp-note"> · {nameOf(r.profile)}</span> : null}
                          {r.error ? <span className="tp-error-text">{r.error}</span> : null}
                        </span>
                        <span className="tp-run-d">{date(r.started_at)}</span>
                      </li>
                    )
                  })}
                </ul>
              </Section>
            )}

            {events.length > 0 && (
              <div className="tp-events">
                <button type="button" className="tp-events-toggle" aria-expanded={logOpen} onClick={() => setLogOpen((o) => !o)}>
                  <span aria-hidden="true">{logOpen ? '▾' : '▸'}</span> <span>{t('tasks.panel.eventLog', { count: events.length })}</span>
                </button>
                {logOpen && (
                  <ul className="tp-log">
                    {events.map((e) => (
                      <li key={e.id}>
                        <span>
                          {e.kind}
                          {payloadText(e.payload) ? ` · ${payloadText(e.payload)}` : ''}
                        </span>
                        <span className="tp-note">{date(e.created_at)}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}

            <Section label={t('tasks.panel.commentsCount', { count: detail!.comments.length })}>
              {detail!.comments.map((c) => (
                <div key={c.id} className="tp-comment">
                  <Ava name={c.author} label={nameOf(c.author)} size={20} />
                  <span className="tp-comment-main">
                    <span>
                      <b>{nameOf(c.author)}</b> <span className="tp-note">{relativeTime(c.created_at)}</span>
                    </span>
                    <Markdown>{c.body}</Markdown>
                  </span>
                </div>
              ))}
              <div className="tp-composer">
                <textarea
                  rows={2}
                  aria-label={t('tasks.panel.newComment')}
                  placeholder={t('tasks.panel.commentPlaceholder')}
                  value={comment}
                  disabled={pending}
                  onChange={(e) => setComment(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                      e.preventDefault()
                      void send()
                    }
                  }}
                />
                <button type="button" className="tp-send" disabled={pending || !comment.trim()} onClick={() => void send()}>{t('tasks.panel.send')}</button>
              </div>
            </Section>
          </>
        )}
      </div>
    </div>
  )
}
