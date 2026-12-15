import { useEffect, useState } from 'react'
import type { SessionListItem } from '../../shared/chat'
import type { GuestBot } from '../../shared/sharing-protocol'
import { formatDate } from '../../shared/i18n/format'
import type { Lang } from '../../shared/i18n'
import { useT } from '../i18n/I18nProvider'
import { groupByDate, previewLine, rowTime, sessionTitle } from '../sessions/SessionList'
import { Group, Note, Row } from '../settings/ui'
import { useNav } from '../shell/Nav'
import { errorText } from '../ui/errorText'
import { EndedPage, GonePage, StateLine } from './ConnectionState'
import { GuestAvatar, Pill, PrimaryBtn } from './parts'
import { isUnlimited } from '../../shared/sharing'
import { usedToday } from './RemoteChat'
import { useRemoteBot, validTime } from './useGuest'
import { MEMORY_DESC_KEY, MEMORY_LABEL_KEY } from './words'

const PAGE = 50

/** "January 10, 2027" (the text around it says until): null = for as long as the host lets it. */
export const untilDate = (at: number, lang: Lang): string => formatDate(new Date(at), lang, 'long').replace(/\.$/, '')

/** 10: a lent bot's page. */
export function RemoteBotPage({ profile }: { profile: string }) {
  const { t, i18n } = useT()
  const nav = useNav()
  const remote = useRemoteBot(profile)
  const { bot, connection, host, name, reach } = remote
  const until = validTime(connection?.expiresAt)
  if (reach === 'ended') return <EndedPage connection={connection} />
  if (reach === 'gone' && connection) return <GonePage connection={connection} />
  return (
    <div className="st gs-page">
      <div className="st-main">
        <div className="st-col">
          <header className="gs-bot-head">
            <GuestAvatar bot={bot ?? { name, avatar: null }} size={38} />
            <div className="gs-bot-text">
              <h1 className="st-title">{name}</h1>
              <span className="st-intro">{t('guest.runsAt', { host })}</span>
            </div>
            {bot && (
              <PrimaryBtn disabled={reach !== 'live'} onClick={() => nav.openSession('', profile)}>
                {t('guest.newChat')}
              </PrimaryBtn>
            )}
          </header>
          <StateLine remote={remote} />
          {bot?.description && (
            <Group title={t('guest.bot.about', { host })}>
              <Note>{bot.description}</Note>
            </Group>
          )}
          {bot && <Rules bot={bot} host={host} />}
          {bot && (
            <Group title={t('guest.bot.limits')}>
              <Row label={t('guest.bot.today')} meta={isUnlimited(bot.dailyLimit) ? t('guest.bot.messagesUnlimited', { count: usedToday(bot).used }) : t('guest.bot.messages', usedToday(bot))} />
              <Row label={t('guest.bot.access')} meta={until !== null ? t('guest.until', { date: untilDate(until, i18n.language as Lang) }) : t('guest.noEnd')} />
            </Group>
          )}
          <Conversations key={profile} profile={profile} live={connection?.state === 'live' && !!bot} />
        </div>
      </div>
    </div>
  )
}

function Rules({ bot, host }: { bot: GuestBot; host: string }) {
  const { t } = useT()
  const r = bot.rules
  const is = (on: boolean) => <Pill tone={on ? 'ok' : 'dim'}>{t(on ? 'guest.bot.yes' : 'guest.bot.no')}</Pill>
  const folder = r.folder
  return (
    <Group title={t('guest.bot.rules')} desc={t('guest.bot.rulesDesc', { host })}>
      <Row label={t(MEMORY_LABEL_KEY[r.memory])} desc={t(MEMORY_DESC_KEY[r.memory], { host })}>
        {r.memory === 'read' ? <Pill tone="dim">{t('guest.bot.readOnly')}</Pill> : is(true)}
      </Row>
      {r.mcp.map((m, i) => (
        <Row key={`${i}:${m}`} label={m} desc={t('guest.bot.mcpDesc', { host })}>
          {is(true)}
        </Row>
      ))}
      <Row label={t('guest.bot.web')}>{is(r.webSearch)}</Row>
      <Row label={t('guest.bot.guestMcp')} desc={r.guestMcp ? t('guest.bot.guestMcpDesc') : undefined}>
        {is(r.guestMcp === true)}
      </Row>
      <Row label={t('guest.bot.files')} desc={folder ? t(folder.write ? 'guest.bot.writes' : 'guest.bot.reads', { folder: folder.name }) : t('guest.bot.noFolder')}>
        {is(!!folder)}
      </Row>
      <Row label={t('guest.bot.terminal')} desc={r.terminal && folder ? t('guest.bot.terminalDesc') : undefined}>
        {is(r.terminal && !!folder)}
      </Row>
    </Group>
  )
}

function Conversations({ profile, live }: { profile: string; live: boolean }) {
  const { t } = useT()
  const nav = useNav()
  const [rows, setRows] = useState<SessionListItem[] | null>(null)
  const [more, setMore] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // What is on screen stays when the host goes away, and is loaded again when it is back.
  useEffect(() => {
    if (!live) return
    let on = true
    window.nisso
      .sessions({ profile, offset: 0 })
      .then((list) => {
        if (!on) return
        setRows(list)
        setMore(list.length >= PAGE)
        setError(null)
      })
      .catch((e: unknown) => on && setError(errorText(e)))
    return () => {
      on = false
    }
  }, [profile, live])
  const older = async () => {
    setBusy(true)
    try {
      const list = await window.nisso.sessions({ profile, offset: rows?.length ?? 0 })
      setRows((r) => [...new Map([...(r ?? []), ...list].map((x) => [x.id, x])).values()])
      setMore(list.length >= PAGE)
      setError(null)
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }
  if (rows === null && !error) return null
  return (
    <section className="st-group" aria-label={t('guest.bot.chats')}>
      <div className="st-group-head">
        <span className="st-group-text">
          <b>{t('guest.bot.chats')}</b>
        </span>
      </div>
      {error && live && (
        <Note tone="bad" role="alert">
          {error}
        </Note>
      )}
      {rows?.length === 0 && <Note>{t('guest.bot.noChats')}</Note>}
      {groupByDate(rows ?? []).map((g) => (
        <div key={g.label} role="group" aria-label={g.label}>
          <div className="sb-group-label">{g.label}</div>
          <div className="st-card">
            {g.rows.map((s) => (
              <button key={s.id} type="button" className="st-row st-row-btn" onClick={() => nav.openSession(s.id, profile)}>
                <span className="st-row-text">
                  <span className="st-row-label gs-cut">{sessionTitle(s)}</span>
                  {previewLine(s) && <span className="st-row-desc gs-cut">{previewLine(s)}</span>}
                </span>
                <span className="st-meta">{rowTime(s.lastActive)}</span>
              </button>
            ))}
          </div>
        </div>
      ))}
      {more && (
        <button type="button" className="st-btn gs-more" disabled={busy || !live} onClick={() => void older()}>
          {t('guest.bot.older')}
        </button>
      )}
    </section>
  )
}
