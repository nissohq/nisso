import { Inbox, Search, X } from 'lucide-react'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { groupInbox, itemTitle, type InboxItem } from '../../shared/inbox'
import { choicesOf, previewOf, senderOf, subjectOf } from '../../shared/inboxText'
import { ProjectFilter, useProjectChoice, type ProjectChoice } from '../projects/ProjectFilter'
import { useProjects } from '../projects/useProjects'
import { useT } from '../i18n/I18nProvider'
import { InboxRow, type RowMode } from './InboxRow'

interface Props {
  items: InboxItem[]
  selectedKey: string | null
  /** Cmd+click asks for a new pane column. */
  onSelect: (key: string, opts?: { newColumn: true }) => void
  /** Marks every informational item done at once. */
  onDismissAll?: (keys: string[]) => void
  /** Bot profile name -> display name. */
  nameOf?: (name: string) => string
  /** j / k / Enter / e on the list (the inbox page; off where the list is embedded). */
  keyboard?: boolean
  /** The project that the list is narrowed to, held by the page: it outlives an opened item. */
  project?: ProjectChoice
  onProject?: (p: ProjectChoice) => void
}

/** Lower case, accents removed: the search ignores case and accents. */
const fold = (s: string): string => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()

export const isTyping = (el: EventTarget | null): boolean =>
  el instanceof HTMLElement && (el.matches('input, textarea, select, [contenteditable]') || el.isContentEditable)

function Group({ title, count, extra, children, collapsed }: { title: string; count: number; extra?: ReactNode; children?: ReactNode; collapsed?: boolean }) {
  const head = (
    <h3 className="rmv-grp">
      {title} <span className="rmv-grp-n">{count}</span>
    </h3>
  )
  if (collapsed)
    return (
      <details className="rmv-group rmv-fold">
        <summary className="rmv-grp-head">{head}</summary>
        {children}
      </details>
    )
  return (
    <section className="rmv-group">
      <div className="rmv-grp-head">
        {head}
        {extra}
      </div>
      {children}
    </section>
  )
}

/**
 * inbox as a message list: For you (to-dos, priority then longest waiting), Activity (informational items),
 * Snoozed and Done ma (both collapsed), with a search. Only to-dos count toward the badge.
 */
export function InboxList({ items, selectedKey, onSelect, onDismissAll, nameOf, keyboard, project = 'all', onProject }: Props) {
  const { t } = useT()
  const [query, setQuery] = useState('')
  const [cursor, setCursor] = useState<string | null>(null)
  const root = useRef<HTMLDivElement>(null)
  const name = nameOf ?? ((n: string) => n)
  const nowS = Math.floor(Date.now() / 1000)
  const g = groupInbox(items, nowS)
  const q = fold(query.trim())
  const { ofItem } = useProjects()
  const isChosen = useProjectChoice(project)
  const match = (i: InboxItem): boolean =>
    isChosen(ofItem(i)) &&
    (!q || fold([senderOf(i, name), itemTitle(i), subjectOf(i), previewOf(i) ?? '', choicesOf(i) ?? ''].join('\n')).includes(q))
  const todo = g.todo.filter(match)
  const info = g.info.filter(match)
  const snoozed = g.snoozed.filter(match)
  const done = g.doneToday.filter(match)
  const rows = (list: InboxItem[], mode: RowMode) => (
    <ul className="rmv-rows">
      {list.map((i) => (
        <InboxRow key={i.key} item={i} variant="list" mode={mode} selected={i.key === selectedKey} focused={keyboard && i.key === cursor} nameOf={name} onOpen={onSelect} />
      ))}
    </ul>
  )

  // j / k move a cursor over For you then Activity, Enter opens, e marks an info row done.
  const order = [...todo, ...info]
  const orderRef = useRef(order)
  orderRef.current = order
  const cursorRef = useRef(cursor)
  cursorRef.current = cursor
  const infoKeys = useRef(new Set<string>())
  infoKeys.current = new Set(info.map((i) => i.key))
  useEffect(() => {
    if (!keyboard) return
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || isTyping(e.target) || isTyping(document.activeElement)) return
      const keys = orderRef.current.map((i) => i.key)
      if (!keys.length) return
      const at = cursorRef.current ? keys.indexOf(cursorRef.current) : -1
      const move = (d: number) => {
        const next = keys[Math.min(keys.length - 1, Math.max(0, at < 0 ? 0 : at + d))]
        setCursor(next)
        root.current?.querySelector<HTMLElement>(`[data-key="${CSS.escape(next)}"]`)?.scrollIntoView({ block: 'nearest' })
      }
      if (e.key === 'j' || e.key === 'ArrowDown') move(1)
      else if (e.key === 'k' || e.key === 'ArrowUp') move(-1)
      else if (e.key === 'Enter' && at >= 0 && !(document.activeElement instanceof HTMLButtonElement)) onSelect(keys[at])
      else if (e.key === 'e' && at >= 0 && infoKeys.current.has(keys[at])) {
        void window.nisso.markRead(keys[at]).catch(() => {})
        setCursor(keys[at + 1] ?? keys[at - 1] ?? null)
      } else return
      e.preventDefault()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [keyboard, onSelect])

  const nothing = todo.length + info.length + snoozed.length + done.length === 0
  const hasAny = g.todo.length + g.info.length + g.snoozed.length + g.doneToday.length > 0
  return (
    <div className="rmv-list" ref={root}>
      <div className="rmv-tools">
        <label className="rmv-search">
          <Search size={14} strokeWidth={1.8} aria-hidden="true" />
          <input
            type="search"
            aria-label={t('home.list.search')}
            placeholder={t('home.list.search')}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && query) {
                e.preventDefault()
                setQuery('')
              }
            }}
          />
          {query && (
            <button type="button" className="rmv-search-x" aria-label={t('home.list.clearSearch')} onClick={() => setQuery('')}>
              <X size={13} strokeWidth={1.8} aria-hidden="true" />
            </button>
          )}
        </label>
        {onProject && <ProjectFilter value={project} onChange={onProject} />}
      </div>
      {(q || hasAny) && nothing ? (
        <p className="rmv-empty">{t('home.list.noMatch')}</p>
      ) : (
        <>
          <Group title={t('home.list.forYou')} count={todo.length}>
            {todo.length > 0 && rows(todo, 'todo')}
          </Group>
          {todo.length === 0 && !q && (
            <div className="rmv-zero">
              <Inbox size={22} strokeWidth={1.5} aria-hidden="true" />
              <p className="rmv-zero-title">{t('home.list.zeroTitle')}</p>
              <p className="rmv-zero-hint">{t('home.list.zeroHint')}</p>
            </div>
          )}
          {(info.length > 0 || !q) && (
            <Group
              title={t('home.list.activity')}
              count={info.length}
              extra={
                onDismissAll && info.length > 0 ? (
                  <button type="button" className="rmv-link" onClick={() => onDismissAll(info.map((i) => i.key))}>
                    {t('home.list.markAllRead')}
                  </button>
                ) : undefined
              }
            >
              {info.length > 0 ? rows(info, 'info') : <p className="rmv-note">{t('home.list.noActivity')}</p>}
            </Group>
          )}
          {snoozed.length > 0 && (
            <Group title={t('home.list.snoozed')} count={snoozed.length} collapsed>
              {rows(snoozed, 'snoozed')}
            </Group>
          )}
          <Group title={t('home.list.doneToday')} count={done.length} collapsed>
            {done.length > 0 ? rows(done, 'done') : <p className="rmv-note">{t('home.list.nothingClosed')}</p>}
          </Group>
        </>
      )}
    </div>
  )
}
