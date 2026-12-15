import { useState } from 'react'
import { remoteBot, type ConnectionView } from '../../shared/sharing-guest'
import type { GuestBot } from '../../shared/sharing-protocol'
import type { Lang } from '../../shared/i18n'
import { useT } from '../i18n/I18nProvider'
import { Btn, Group, Row } from '../settings/ui'
import { useNav } from '../shell/Nav'
import { errorText } from '../ui/errorText'
import { relativeTime } from '../ui/relativeTime'
import { ForgetDialog } from './ForgetDialog'
import { spaced } from './JoinPage'
import { GuestAvatar, Pill } from './parts'
import { untilDate } from './RemoteBotPage'
import { allowsOwnMcp, hostOf, neverJoined, useNow, validTime } from './useGuest'
import { PILL_KEY, SUM_KEY } from './words'

const TONE: Record<ConnectionView['state'], 'ok' | 'warn' | 'bad' | 'dim'> = {
  joining: 'warn', connecting: 'dim', live: 'ok', unreachable: 'dim', suspended: 'warn', expired: 'warn', ended: 'bad', tooOld: 'warn', stranger: 'warn'
}

/** What the bot may do, in a line. */
function useSummary(): (b: GuestBot) => string {
  const { t } = useT()
  return (b) => {
    const r = b.rules
    const parts = [
      t(SUM_KEY[r.memory]),
      r.folder ? t(r.folder.write ? 'guest.sum.writes' : 'guest.sum.reads', { folder: r.folder.name }) : t('guest.sum.noFolder'),
      ...(r.webSearch ? [t('guest.sum.web')] : []),
      ...(r.terminal && r.folder ? [t('guest.sum.terminal')] : []),
      ...r.mcp
    ].join(', ')
    return parts.charAt(0).toUpperCase() + parts.slice(1)
  }
}

/** 12: the hosts this machine is connected to. `onMcp`: opens screen 16 for that one. */
export function ConnectionsSection({ list, onWait, onMcp }: { list: ConnectionView[]; onWait: (id: string) => void; onMcp?: (id: string) => void }) {
  return list.map((c) => (c.state === 'joining' ? <Joining key={c.id} c={c} onWait={onWait} /> : <Connected key={c.id} c={c} onMcp={onMcp} />))
}

function Joining({ c, onWait }: { c: ConnectionView; onWait: (id: string) => void }) {
  const { t } = useT()
  const [error, setError] = useState<string | null>(null)
  return (
    <Group title={t('guest.wait.title')}>
      <Row label={t('guest.conn.number')} desc={error ?? t('guest.wait.closable')} meta={spaced(c) || undefined}>
        {c.number && <Btn onClick={() => onWait(c.id)}>{t('guest.conn.show')}</Btn>}
        <Btn danger onClick={() => void window.nisso.guestForget(c.id).catch((e: unknown) => setError(errorText(e)))}>
          {t('guest.wait.cancel')}
        </Btn>
      </Row>
    </Group>
  )
}

function Connected({ c, onMcp }: { c: ConnectionView; onMcp?: (id: string) => void }) {
  const { t, i18n } = useT()
  const nav = useNav()
  const now = useNow()
  const summary = useSummary()
  const [asking, setAsking] = useState(false)
  const host = hostOf(c)
  const ended = c.state === 'ended'
  const at = validTime(c.lastSeenAt)
  const until = validTime(c.expiresAt)
  const never = neverJoined(c)
  const seen = c.state === 'live' ? t('guest.conn.seenNow') : at !== null ? t('guest.conn.seen', { when: relativeTime(at / 1000, now) }) : undefined
  return (
    <Group title={t('guest.hostGroup', { host })}>
      <Row label={t('guest.conn.state')} desc={c.state === 'tooOld' ? t('guest.state.tooOld') : c.state === 'stranger' ? t('guest.state.stranger') : c.state === 'unreachable' ? [seen, t(c.door === 'public' ? 'guest.state.maybeOff' : 'guest.state.checkTailscale')].filter(Boolean).join(' ') : seen}>
        {c.state !== 'live' && !ended && <Btn onClick={() => void window.nisso.guestRetry(c.id).catch(() => {})}>{t('guest.state.retry')}</Btn>}
        <Pill tone={TONE[c.state]}>{never ? t('guest.pill.never') : t(PILL_KEY[c.state])}</Pill>
      </Row>
      {c.bots.map((b) => (
        <div key={b.share} className="st-row">
          <GuestAvatar bot={b} size={28} />
          <span className="st-row-text">
            <span className="st-row-label">{b.name}</span>
            <span className="st-row-desc">{summary(b)}</span>
          </span>
          {!ended && (
            <Btn label={t('guest.conn.openBot', { name: b.name })} onClick={() => nav.openBot(remoteBot(c.id, b.share))}>
              {t('guest.conn.open')}
            </Btn>
          )}
        </div>
      ))}
      {onMcp && allowsOwnMcp(c) && (
        <Row label={t('guest.mcp.row')} desc={t('guest.mcp.rowDesc', { host })}>
          <Btn label={t('guest.mcp.openFor', { host })} onClick={() => onMcp(c.id)}>
            {t('guest.mcp.open')}
          </Btn>
        </Row>
      )}
      {!ended && <Row label={t('guest.conn.valid')} meta={until !== null ? t('guest.until', { date: untilDate(until, i18n.language as Lang) }) : t('guest.noEnd')} />}
      <Row label={never ? t('guest.wait.refused') : ended ? t('guest.ended.short') : t('guest.conn.leave')} desc={never ? t('guest.wait.refusedText') : ended ? t('guest.ended.text', { host }) : t('guest.conn.leaveDesc')}>
        <Btn danger onClick={() => setAsking(true)} label={t('guest.conn.leaveFrom', { host, what: t(ended ? 'guest.forget.yesEnded' : 'guest.forget.yes') })}>
          {t(ended ? 'guest.forget.yesEnded' : 'guest.forget.yes')}
        </Btn>
      </Row>
      {asking && <ForgetDialog connection={c} onClose={() => setAsking(false)} />}
    </Group>
  )
}
