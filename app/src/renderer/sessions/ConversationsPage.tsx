import { useCallback, useEffect, useMemo, useState, type ReactNode, type UIEvent } from 'react'
import type { SessionListItem } from '../../shared/chat'
import { BotPicker, type PickerBot } from '../cron/BotPicker'
import { useT } from '../i18n/I18nProvider'
import { choiceNow, ProjectFilter, ProjectUnknown, useProjectChoice, type ProjectChoice } from '../projects/ProjectFilter'
import { FailedLine, newestFirst } from '../projects/ProjectTabs'
import { useProjectItems } from '../projects/useProjectItems'
import { useProjects } from '../projects/useProjects'
import { SidebarConversation } from '../shell/SidebarConversation'
import { OtherWorkList } from '../machines/OtherWorkList'
import { useUnread } from './unread'
import { usePagedSessions } from './usePagedSessions'
import '../projects/projects.css'

/** Older pages are read until this many rows can be seen. */
const ENOUGH = 30

export interface RowFilter {
  isIn(row: SessionListItem): boolean
  choice: ProjectChoice
  /** The chosen project's own list, which has all of its conversations, however old. `rows` null: not read yet. */
  own?: { rows: SessionListItem[] | null; isShort: boolean; reload(): void }
}

/** All conversations where there are projects: every bot's on one list, or the full list of one (`ofBot`). */
export function ConversationsPage({ bots, bot, onBot, isReady, ofBot }: {
  bots: PickerBot[]
  bot: string
  onBot: (id: string) => void
  /** The names of the bots are known. */
  isReady: boolean
  ofBot: (filter: RowFilter) => ReactNode
}) {
  const { t } = useT()
  const all = useProjects()
  const [choice, setChoice] = useState<ProjectChoice>('all')
  const isChosen = useProjectChoice(choice)
  const isIn = (row: SessionListItem): boolean => isChosen(all.sessionIn(row))
  const now = choiceNow(choice, all)
  const project = now && now !== 'all' ? all.byId(now.id) : null
  const { items, failed, reload } = useProjectItems(project)
  const sessions = useMemo(() => items && newestFirst(items.sessions), [items])
  const own = project ? { rows: sessions, isShort: failed.includes('sessions'), reload: () => void reload() } : undefined
  const isFew = own?.isShort && <FailedLine source="sessions" hasRows={!!own.rows?.length} onRetry={reload} />
  return (
    <div className="pj-page has-projects">
      <header className="pj-conv-head">
        <h1>{t('projects.tab.sessions')}</h1>
        <ProjectFilter value={choice} onChange={setChoice} />
        <BotPicker bots={bots} value={bot} onChange={onBot} />
      </header>
      <OtherWorkList of="sessions" bot={bot} />
      {bot ? (
        <div className="pj-conv-bot">
          {isFew}
          {ofBot({ isIn, choice: now, own })}
        </div>
      ) : own ? (
        <div className="pj-conv-body">
          {isFew}
          {!own.rows ? <p className="pj-empty">{t('common.loading')}</p> : own.rows.length ? <Rows rows={own.rows} onChanged={own.reload} /> : !own.isShort && <p className="pj-empty">{t('projects.filter.sessions')}</p>}
        </div>
      ) : (
        isReady && <OfAll bots={bots.map((b) => b.id).join('|')} choice={now} isIn={isIn} />
      )}
    </div>
  )
}

function Rows({ rows, onChanged }: { rows: SessionListItem[]; onChanged: () => void }) {
  const unread = useUnread()
  return (
    <div className="pj-card">
      {rows.map((s) => (
        <SidebarConversation key={`${s.profile}:${s.id}`} row={s} selected={false} unread={unread.ids.has(s.id)} detailed="project" onChanged={onChanged} />
      ))}
    </div>
  )
}

function OfAll({ bots, choice, isIn }: { bots: string } & Omit<RowFilter, 'own'>) {
  const { t } = useT()
  const { sessionIn } = useProjects()
  const { rows, more, isLoading, isWaiting, failed, loadMore, reload } = usePagedSessions(bots)
  const shown = rows?.filter(isIn) ?? []
  const belongs = rows?.map(sessionIn) ?? []
  const isShort = more && !isLoading && shown.length < ENOUGH
  useEffect(() => {
    if (isShort) loadMore()
  }, [isShort, loadMore])
  const next = useCallback(() => {
    if (more && !isLoading) loadMore()
  }, [more, isLoading, loadMore])
  const onScroll = (e: UIEvent<HTMLDivElement>): void => {
    const el = e.currentTarget
    if (el.scrollHeight - el.scrollTop - el.clientHeight < 160) next()
  }
  const isSearching = isLoading || isShort || isWaiting
  const isUnknown = choice === null && belongs.includes(undefined)
  return (
    <div className="pj-conv-body" onScroll={onScroll}>
      {failed && <FailedLine source="sessions" hasRows={shown.length > 0} onRetry={reload} />}
      <ProjectUnknown choice={choice} of={belongs} onRetry={reload} />
      {shown.length > 0 && <Rows rows={shown} onChanged={reload} />}
      {shown.length === 0 && !isSearching && !failed && !isUnknown && <p className="pj-empty">{rows?.length ? t('projects.filter.sessions') : t('sessions.empty')}</p>}
      {isSearching && (shown.length < ENOUGH || more) && <p className="pj-empty">{t('common.loading')}</p>}
      {more && !isLoading && !isShort && (
        <button type="button" className="btn-outline pj-conv-more" onClick={next}>{t('projects.filter.more')}</button>
      )}
    </div>
  )
}
