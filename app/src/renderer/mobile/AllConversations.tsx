import { Ellipsis, Plus, Search } from 'lucide-react'
import { DropdownMenu as Menu } from 'radix-ui'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { SessionListItem } from '../../shared/chat'
import { MAIN_BOT } from '../../shared/main-bot'
import { BotAvatar } from '../bots/BotAvatar'
import { showBotToast } from '../bots/actions/toast'
import { useBotNames, useBots } from '../hooks/useBotNames'
import { useT } from '../i18n/I18nProvider'
import { useProjectMenu } from '../projects/conversationProject'
import { ProjectMenuItems } from '../projects/HeadProject'
import { choiceNow, ProjectFilter, ProjectUnknown, useProjectChoice, type ProjectChoice } from '../projects/ProjectFilter'
import { FailedLine, newestFirst } from '../projects/ProjectTabs'
import { useProjectItems } from '../projects/useProjectItems'
import { useProjects } from '../projects/useProjects'
import { groupByDate, loadPage, ofProject, previewLine, rowTime, sessionTitle } from '../sessions/SessionList'
import { unreadStore, useUnread } from '../sessions/unread'
import { errorText } from '../ui/errorText'
import { BackBar } from './BackBar'
import { useLongPress } from './longPress'

const PAGE = 50
const DEBOUNCE_MS = 300
/** The engine is still starting: look again this often. */
const STARTING_MS = 5_000
/** Older pages are read until a narrowed list has this many rows to show. */
const ENOUGH = 30

interface Loaded {
  rows: SessionListItem[]
  more: boolean
  state: 'ready' | 'waiting' | 'failed'
  /** The search that these rows answer. */
  q: string
}

/** What one bot gave so far: its rows, and whether it has older ones. */
interface BotPages {
  rows: SessionListItem[]
  more: boolean
  waiting: boolean
  failed: boolean
}

/** The bots' pages from `from` up to `pages`, each bot only while it has more. */
async function loadPages(profiles: string[], q: string, from: number, pages: number, had: Map<string, BotPages>): Promise<Map<string, BotPages>> {
  const lists = await Promise.all(
    profiles.map(async (profile): Promise<[string, BotPages]> => {
      const before = had.get(profile)
      if (before && (!before.more || before.failed)) return [profile, before]
      const got: BotPages = { rows: [...(before?.rows ?? [])], more: false, waiting: before?.waiting ?? false, failed: false }
      try {
        for (let p = from; p < pages; p++) {
          const page = await loadPage({ profile, ...(q ? { q } : {}), offset: p * PAGE })
          if (page.state !== 'ready') got.waiting = true
          got.rows.push(...page.sessions)
          if (page.sessions.length < PAGE) break
          if (p === pages - 1) got.more = true
        }
      } catch {
        got.failed = true
      }
      return [profile, got]
    })
  )
  return new Map(lists)
}

/** All bots' rows, merged newest first. */
function merged(per: Map<string, BotPages>, q: string): Loaded {
  const all = [...per.values()]
  const byId = new Map(all.flatMap((b) => b.rows).map((r) => [`${r.profile}:${r.id}`, r]))
  const rows = [...byId.values()].sort((a, b) => (b.lastActive ?? 0) - (a.lastActive ?? 0))
  const state = all.length > 0 && all.every((b) => b.failed) ? 'failed' : all.some((b) => b.waiting) ? 'waiting' : 'ready'
  return { rows, more: all.some((b) => b.more), state, q }
}

/**
 * Every conversation with every bot, by day, with a search field; where there are projects, a filter by project. `onNew`: in
 * the iPhone app, where this is a tab and there is no "+" in the bar.
 */
export function AllConversations({ resumeKey, onBack, onNew, onOpen }: { resumeKey: number; onBack?: () => void; onNew?: () => void; onOpen: (id: string, profile: string) => void }) {
  const { t } = useT()
  const names = useBots().map((b) => b.name)
  const profiles = [MAIN_BOT, ...names.filter((n) => n !== MAIN_BOT)].join('|')
  const [input, setInput] = useState('')
  const [q, setQ] = useState('')
  const [pages, setPages] = useState(1)
  const [again, setAgain] = useState(0)
  const [data, setData] = useState<Loaded | null>(null)

  const all = useProjects()
  const [choice, setChoice] = useState<ProjectChoice>('all')
  const now = choiceNow(choice, all)
  const isChosen = useProjectChoice(choice)
  const isIn = (row: SessionListItem): boolean => isChosen(all.sessionIn(row))
  const project = now && now !== 'all' ? all.byId(now.id) : null
  const own = useProjectItems(project)
  const ownRows = useMemo(() => own.items && newestFirst(own.items.sessions), [own.items])
  const isOwnShort = own.failed.includes('sessions')

  useEffect(() => {
    const timer = setTimeout(() => {
      setQ(input.trim())
      setPages(1)
    }, DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [input])

  // The pages read so far, for this search: one more page reads only that page.
  const read = useRef<{ of: string; pages: number; per: Map<string, BotPages> } | null>(null)
  useEffect(() => {
    let live = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const of = `${profiles}\n${q}\n${again}\n${resumeKey}`
    const had = read.current?.of === of && read.current.pages < pages ? read.current : null
    void loadPages(profiles.split('|'), q, had?.pages ?? 0, pages, had?.per ?? new Map()).then((per) => {
      if (!live) return
      read.current = { of, pages, per }
      const d = merged(per, q)
      unreadStore().noteRows(d.rows)
      setData(d)
      if (d.state !== 'ready') timer = setTimeout(() => setAgain((n) => n + 1), STARTING_MS)
    })
    return () => {
      live = false
      clearTimeout(timer)
    }
  }, [profiles, q, pages, again, resumeKey])

  const isAnswered = data !== null && data.q === q
  const hits = isAnswered ? data.rows : []
  // A project's own list has all of its conversations, however old; "No project" has only the pages read so far.
  const shown = !data ? [] : now === 'all' ? data.rows : project ? ofProject(ownRows ?? [], q, hits, isIn) : data.rows.filter(isIn)
  const isNarrowed = now !== 'all'
  // The engine takes only so many found messages, so only a search that found nothing is surely whole.
  const isCut = isNarrowed && !!q && isAnswered && (data.rows.length > 0 || (!!project && data.state !== 'ready'))
  const belongs = now === null ? (data?.rows.map(all.sessionIn) ?? []) : []
  const isShort = now === null && !q && isAnswered && data.state === 'ready' && data.more && shown.length < ENOUGH
  useEffect(() => {
    if (isShort) setPages((n) => n + 1)
  }, [isShort, data])

  const groups = useMemo(() => groupByDate(shown), [shown])
  const isLoading = data === null || (data.state === 'waiting' && data.rows.length === 0) || isShort || (!!project && (!ownRows || (!!q && !isAnswered)))
  const note = isLoading
    ? t('common.loading')
    : !project && data.state === 'failed'
      ? t('common.unavailable')
      : shown.length > 0
        ? null
        : !isNarrowed
          ? t(q ? 'mobile.all.noMatch' : 'sessions.empty')
          : isCut || (project && isOwnShort) || belongs.includes(undefined)
            ? null
            : t('projects.filter.sessions')
  return (
    <>
      <BackBar label={t('mobile.back')} title={t('shell.routes.sessions')} onBack={onBack}>
        {onNew && (
          <button type="button" className="m-icon-btn" aria-label={t('shell.newChat')} onClick={onNew}>
            <Plus size={22} strokeWidth={1.8} aria-hidden="true" />
          </button>
        )}
      </BackBar>
      <label className="m-search">
        <Search size={17} strokeWidth={1.8} aria-hidden="true" />
        <input type="search" value={input} placeholder={t('sessions.search')} aria-label={t('sessions.search')} onChange={(e) => setInput(e.target.value)} />
      </label>
      {all.enabled && (
        <div className="m-filters">
          <ProjectFilter value={choice} onChange={setChoice} />
        </div>
      )}
      {project && isOwnShort && <FailedLine source="sessions" hasRows={shown.length > 0} onRetry={own.reload} />}
      <ProjectUnknown choice={now} of={belongs} onRetry={() => setAgain((n) => n + 1)} />
      {isCut && <p className="m-muted" role="status">{t(project && !isOwnShort ? 'projects.filter.cutMessages' : 'projects.filter.cut')}</p>}
      {note && <p className="m-muted">{note}</p>}
      {groups.map((g) => (
        <section key={g.label}>
          <h2 className="m-group">{g.label}</h2>
          <ul className="m-cardlist">
            {g.rows.map((s) => (
              <Row key={`${s.profile || MAIN_BOT}:${s.id}`} s={s} onOpen={onOpen} />
            ))}
          </ul>
        </section>
      ))}
      {data?.more && !project && !isShort && (
        <button type="button" className="m-btn m-wide" onClick={() => setPages((n) => n + 1)}>
          {t('mobile.all.older')}
        </button>
      )}
    </>
  )
}

/** One conversation; held, or with its button, it has the menu of its project. */
function Row({ s, onOpen }: { s: SessionListItem; onOpen: (id: string, profile: string) => void }) {
  const { t } = useT()
  const nameOf = useBotNames()
  const unread = useUnread()
  const [isMenuOpen, setMenuOpen] = useState(false)
  const menu = useProjectMenu((e) => showBotToast({ tone: 'bad', text: errorText(e) || t('manage.failed') }))
  const profile = s.profile || MAIN_BOT
  const items = menu(s)
  const hasMenu = items.length > 0
  const press = useLongPress(() => setMenuOpen(true), hasMenu)
  const title = sessionTitle(s)
  return (
    <li className={hasMenu ? 'm-conv-li' : undefined}>
      <button type="button" className="m-conv-row" {...press} onClick={() => onOpen(s.id, profile)}>
        <BotAvatar profile={profile} label={nameOf(profile)} size={32} />
        <span className="m-conv-row-text">
          <span className="m-conv-row-title">{title}</span>
          <span className="m-conv-row-sub">{previewLine(s) || nameOf(profile)}</span>
        </span>
        <span className="m-conv-row-end">
          <time>{rowTime(s.lastActive)}</time>
          {unread.ids.has(s.id) && <span className="unread-dot" role="img" aria-label={t('sessions.newReply')} />}
        </span>
      </button>
      {hasMenu && (
        <Menu.Root modal={false} open={isMenuOpen} onOpenChange={setMenuOpen}>
          <Menu.Trigger className="m-row-menu" aria-label={t('mobile.all.options', { title })}>
            <Ellipsis size={18} strokeWidth={1.8} aria-hidden="true" />
          </Menu.Trigger>
          <Menu.Portal>
            <Menu.Content className="pj-menu" align="end" sideOffset={4} collisionPadding={8} aria-label={title}>
              <ProjectMenuItems items={items} />
            </Menu.Content>
          </Menu.Portal>
        </Menu.Root>
      )}
    </li>
  )
}
