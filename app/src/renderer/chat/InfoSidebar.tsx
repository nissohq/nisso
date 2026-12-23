import { isOnMac } from '../mobile/platform'
import { Info } from 'lucide-react'
import { useRef, useState, type KeyboardEvent, type PointerEvent } from 'react'
import type { ServerRequest } from '../../shared/chat'
import type { Artifact } from '../artifacts/extract'
import type { SessionTask } from '../../shared/home'
import type { ChatMessage } from './model'
import { BrowserTab } from './panel/browser/BrowserTab'
import { ScreenTab } from './panel/screen/ScreenTab'
import { clampWidth, writeWidth } from './panel/infoLayout'
import type { InfoTab } from './panel/infoTab'
import type { LiveDot, LiveDots } from './panel/liveDot'
import { ArtifactPreview, ArtifactTab, type ArtifactMeta } from './panel/ArtifactTab'
import { TaskDetail } from './panel/openTask'
import { TaskTab } from './panel/TaskTab'
import './panel/panel.css'
import { useT } from '../i18n/I18nProvider'
import { useKanban } from '../hooks/useKanban'

const OPEN_KEY = 'nisso.infoOpen'
const OPEN_MAX = 200

function readOpenList(): string[] {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(OPEN_KEY) ?? '[]')
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
  } catch {
    return []
  }
}

/** Whether the info sidebar was left open in this conversation (remembered until closed). */
export function readInfoOpen(key: string | null): boolean {
  return key != null && readOpenList().includes(key)
}

export function writeInfoOpen(key: string | null, open: boolean): void {
  if (key == null) return
  const rest = readOpenList().filter((k) => k !== key)
  try {
    localStorage.setItem(OPEN_KEY, JSON.stringify(open ? [...rest, key].slice(-OPEN_MAX) : rest))
  } catch {
    /* per-viewer convenience only */
  }
}

/** The one header button that toggles the info sidebar; the dot shows what the bot is doing in its browser or on this Mac. */
export function InfoButton({ count, open, onClick, dot = null }: { count: number; open: boolean; onClick: () => void; dot?: LiveDot }) {
  const { t } = useT()
  return (
    <button type="button" className="btn-ghost chat-info-btn" aria-label={t('chat.info.label')} title={t('chat.info.label')} aria-expanded={open} aria-controls="info-sidebar" onClick={onClick}>
      {dot ? <span className={`ip-dot ip-dot-${dot}`} data-live={dot} aria-hidden /> : <Info size={14} strokeWidth={1.6} aria-hidden />}
      {t('chat.info.button')}
      <span className="chat-info-count" aria-hidden>
        {count}
      </span>
    </button>
  )
}

export interface InfoSidebarProps {
  tasks: SessionTask[]
  artifacts: Artifact[]
  meta: ArtifactMeta
  onClose: () => void
  /** The open tab and its setter (ChatView owns it: it sizes the chat column and answers openInfoTab). */
  tab: InfoTab
  onTab: (t: InfoTab) => void
  /** The width of the live tabs, and its setter (a dragged width). */
  liveWidth: number
  onLiveWidth: (w: number) => void
  profile: string
  sessionKey: string
  messages: ChatMessage[]
  pendingRequests: ServerRequest[]
  onRespond: (id: string, result: object) => Promise<void>
  dots: LiveDots
}

const STEP = 24

/**
 * Right panel with four tabs: the session's tasks and artifacts, the bot's browser and its computer-use screen.
 * A task opens its sheet in place of the panel, an artifact its preview inside the tab. Render only while open.
 * The two live tabs are wider (the width comes from the `--info-w` ChatView sets) and resizable at the left edge.
 */
export function InfoSidebar({ tasks, artifacts, meta, onClose, tab: chosen, onTab, liveWidth, onLiveWidth, profile, sessionKey, messages, pendingRequests, onRespond, dots }: InfoSidebarProps) {
  const { t: tr } = useT()
  const kanban = useKanban()
  // A bot on the VPS works in the VPS's own browser, which has no window: nothing of it can be shown.
  const hasLive = isOnMac()
  const tab = (chosen === 'tasks' && !kanban) || (!hasLive && (chosen === 'browser' || chosen === 'screen')) ? 'artifacts' : chosen
  const [task, setTask] = useState<SessionTask | null>(null)
  const [artKey, setArtKey] = useState<string | null>(null)
  const [dragging, setDragging] = useState(false)
  const handle = useRef<HTMLDivElement>(null)
  const setTab = (t: InfoTab) => {
    onTab(t)
    setArtKey(null)
  }
  const tabs: { key: InfoTab; label: string; count: number | null; dot: LiveDot }[] = [
    ...(kanban ? [{ key: 'tasks' as const, label: tr('chat.info.tasks'), count: tasks.length, dot: null }] : []),
    { key: 'artifacts', label: tr('chat.info.artifacts'), count: artifacts.length, dot: null },
    ...(hasLive
      ? [
          { key: 'browser' as const, label: tr('chat.info.browser'), count: null, dot: dots.browser },
          { key: 'screen' as const, label: tr('chat.info.screen'), count: null, dot: dots.screen }
        ]
      : [])
  ]
  if (task) {
    return (
      <aside id="info-sidebar" className="info-panel-root" aria-label={tr('chat.info.taskSheet')}>
        <div className="ip-task-sheet">
          <TaskDetail board={task.board} taskId={task.id} onClose={() => setTask(null)} />
        </div>
      </aside>
    )
  }
  const live = tab === 'browser' || tab === 'screen'
  const available = () => handle.current?.parentElement?.getBoundingClientRect().width ?? 0
  const resize = (w: number) => onLiveWidth(clampWidth(w, available()))
  const onDown = (e: PointerEvent<HTMLDivElement>) => {
    e.currentTarget.setPointerCapture?.(e.pointerId)
    setDragging(true)
  }
  const onMove = (e: PointerEvent<HTMLDivElement>) => {
    if (!dragging) return
    const parent = handle.current?.parentElement?.getBoundingClientRect()
    if (parent) resize(parent.right - e.clientX)
  }
  const onUp = () => {
    setDragging(false)
    writeWidth(liveWidth)
  }
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
    e.preventDefault()
    const next = clampWidth(liveWidth + (e.key === 'ArrowLeft' ? STEP : -STEP), available())
    onLiveWidth(next)
    writeWidth(next)
  }
  const picked = artKey ? artifacts.find((a) => a.key === artKey) ?? null : null
  return (
    <>
      <aside id="info-sidebar" className={`info-panel-root${live ? ' ip-live' : ''}`} aria-label={tr('chat.info.label')}>
        <header className="ip-head">
          <div className="ip-tabs" role="tablist" aria-label={tr('chat.info.label')}>
            {tabs.map((t) => (
              <button
                key={t.key}
                type="button"
                role="tab"
                id={`info-tab-${t.key}`}
                aria-selected={tab === t.key}
                aria-controls={`info-panel-${t.key}`}
                className="ip-tab"
                onClick={() => setTab(t.key)}
              >
                {t.label}
                {t.count != null && (
                  <>
                    {' '}
                    <span className="ip-tab-count">{t.count}</span>
                  </>
                )}
                {t.dot && <span className={`ip-dot ip-dot-${t.dot}`} data-live={t.dot} role="img" aria-label={tr(DOT_LABEL_KEYS[t.dot])} />}
              </button>
            ))}
          </div>
          <button type="button" className="ip-close" aria-label={tr('bots.progress.close')} onClick={onClose}>
            ×
          </button>
        </header>
        <div role="tabpanel" id={`info-panel-${tab}`} aria-labelledby={`info-tab-${tab}`} className="ip-body">
          {tab === 'tasks' ? (
            <TaskTab tasks={tasks} onOpen={setTask} />
          ) : tab === 'browser' ? (
            <BrowserTab profile={profile} sessionKey={sessionKey} />
          ) : tab === 'screen' ? (
            <ScreenTab profile={profile} sessionKey={sessionKey} messages={messages} pendingRequests={pendingRequests} onRespond={onRespond} />
          ) : picked ? (
            <ArtifactPreview artifact={picked} meta={meta} onBack={() => setArtKey(null)} />
          ) : (
            <ArtifactTab artifacts={artifacts} meta={meta} onPick={(a) => setArtKey(a.key)} />
          )}
        </div>
      </aside>
      {live && (
        <div
          ref={handle}
          className={`ip-resize${dragging ? ' is-dragging' : ''}`}
          role="separator"
          aria-orientation="vertical"
          aria-label={tr('chat.info.resize')}
          aria-valuenow={liveWidth}
          tabIndex={0}
          onPointerDown={onDown}
          onPointerMove={onMove}
          onPointerUp={onUp}
          onPointerCancel={onUp}
          onKeyDown={onKey}
        />
      )}
    </>
  )
}

const DOT_LABEL_KEYS: Record<Exclude<LiveDot, null>, string> = {
  watch: 'chat.dot.watch',
  waiting: 'browser.bar.waiting',
  user: 'browser.bar.youDrive',
  perm: 'chat.dot.perm'
}
