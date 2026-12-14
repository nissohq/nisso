import { Search } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import type { SessionListItem } from '../../shared/chat'
import { MAIN_BOT } from '../../shared/main-bot'
import { BotAvatar } from '../bots/BotAvatar'
import { useBotNames, useBots } from '../hooks/useBotNames'
import { useT } from '../i18n/I18nProvider'
import { groupByDate, loadPage, previewLine, rowTime, sessionTitle } from '../sessions/SessionList'
import { unreadStore, useUnread } from '../sessions/unread'
import { BackBar } from './BackBar'

const PAGE = 50
const DEBOUNCE_MS = 300
/** The engine is still starting: look again this often. */
const STARTING_MS = 5_000

interface Loaded {
  rows: SessionListItem[]
  more: boolean
  state: 'ready' | 'waiting' | 'failed'
}

/** The first `pages` pages of every bot, merged newest first. */
async function loadAll(profiles: string[], q: string, pages: number): Promise<Loaded> {
  let more = false
  let waiting = false
  let failed = 0
  const lists = await Promise.all(
    profiles.map(async (profile) => {
      const rows: SessionListItem[] = []
      try {
        for (let p = 0; p < pages; p++) {
          const page = await loadPage({ profile, ...(q ? { q } : {}), offset: p * PAGE })
          if (page.state !== 'ready') waiting = true
          rows.push(...page.sessions)
          if (page.sessions.length < PAGE) break
          if (p === pages - 1) more = true
        }
      } catch {
        failed++
      }
      return rows
    })
  )
  const byId = new Map(lists.flat().map((r) => [`${r.profile}:${r.id}`, r]))
  const rows = [...byId.values()].sort((a, b) => (b.lastActive ?? 0) - (a.lastActive ?? 0))
  return { rows, more, state: failed === profiles.length ? 'failed' : waiting ? 'waiting' : 'ready' }
}

/** Every conversation with every bot, by day, with a search field. */
export function AllConversations({ resumeKey, onBack, onOpen }: { resumeKey: number; onBack: () => void; onOpen: (id: string, profile: string) => void }) {
  const { t } = useT()
  const names = useBots().map((b) => b.name)
  const nameOf = useBotNames()
  const unread = useUnread()
  const profiles = [MAIN_BOT, ...names.filter((n) => n !== MAIN_BOT)].join('|')
  const [input, setInput] = useState('')
  const [q, setQ] = useState('')
  const [pages, setPages] = useState(1)
  const [again, setAgain] = useState(0)
  const [data, setData] = useState<Loaded | null>(null)

  useEffect(() => {
    const timer = setTimeout(() => {
      setQ(input.trim())
      setPages(1)
    }, DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [input])

  useEffect(() => {
    let live = true
    let timer: ReturnType<typeof setTimeout> | undefined
    void loadAll(profiles.split('|'), q, pages).then((d) => {
      if (!live) return
      unreadStore().noteRows(d.rows)
      setData(d)
      if (d.state !== 'ready') timer = setTimeout(() => setAgain((n) => n + 1), STARTING_MS)
    })
    return () => {
      live = false
      clearTimeout(timer)
    }
  }, [profiles, q, pages, again, resumeKey])

  const groups = useMemo(() => groupByDate(data?.rows ?? []), [data])
  const note =
    data === null || (data.state === 'waiting' && data.rows.length === 0)
      ? t('common.loading')
      : data.state === 'failed'
        ? t('common.unavailable')
        : data.rows.length === 0
          ? t(q ? 'mobile.all.noMatch' : 'sessions.empty')
          : null
  return (
    <>
      <BackBar label={t('mobile.back')} title={t('shell.routes.sessions')} onBack={onBack} />
      <label className="m-search">
        <Search size={17} strokeWidth={1.8} aria-hidden="true" />
        <input type="search" value={input} placeholder={t('sessions.search')} aria-label={t('sessions.search')} onChange={(e) => setInput(e.target.value)} />
      </label>
      {note && <p className="m-muted">{note}</p>}
      {groups.map((g) => (
        <section key={g.label}>
          <h2 className="m-group">{g.label}</h2>
          <ul className="m-cardlist">
            {g.rows.map((s) => {
              const profile = s.profile || MAIN_BOT
              return (
                <li key={`${profile}:${s.id}`}>
                  <button type="button" className="m-conv-row" onClick={() => onOpen(s.id, profile)}>
                    <BotAvatar profile={profile} label={nameOf(profile)} size={32} />
                    <span className="m-conv-row-text">
                      <span className="m-conv-row-title">{sessionTitle(s)}</span>
                      <span className="m-conv-row-sub">{previewLine(s) || nameOf(profile)}</span>
                    </span>
                    <span className="m-conv-row-end">
                      <time>{rowTime(s.lastActive)}</time>
                      {unread.ids.has(s.id) && <span className="unread-dot" role="img" aria-label={t('sessions.newReply')} />}
                    </span>
                  </button>
                </li>
              )
            })}
          </ul>
        </section>
      ))}
      {data?.more && (
        <button type="button" className="m-btn m-wide" onClick={() => setPages((n) => n + 1)}>
          {t('mobile.all.older')}
        </button>
      )}
    </>
  )
}
