import { Lock } from 'lucide-react'
import { useState } from 'react'
import { useNav } from '../shell/Nav'
import { openSettings } from '../settings/sectionStore'
import { useT } from '../i18n/I18nProvider'
import { Btn } from '../settings/ui'
import { relativeTime } from '../ui/relativeTime'
import { remoteBot, type ConnectionView } from '../../shared/sharing-guest'
import { ForgetDialog } from './ForgetDialog'
import { openConnections, openJoin } from './joinSignal'
import { PrimaryBtn } from './parts'
import { hostOf, neverJoined, useNow, useQuotaWatch, validTime, type Reach, type RemoteBot } from './useGuest'

/** The states that a line above the composer tells; the rest take the whole page, or need no word. */
const LINES = {
  connecting: 'guest.state.connecting',
  unreachable: 'guest.state.unreachable',
  suspended: 'guest.state.suspended',
  expired: 'guest.state.expired',
  tooOld: 'guest.state.tooOld',
  stranger: 'guest.state.stranger',
  gone: 'guest.state.gone',
  stopped: 'guest.state.stopped',
  quota: 'guest.state.quota'
} as const satisfies Partial<Record<Reach, string>>

const CAN_RETRY: ReadonlySet<Reach> = new Set(['unreachable', 'suspended', 'expired', 'tooOld', 'stranger', 'quota'])

/** Why the bot cannot be talked to now, and what can be done about it. */
export function StateLine({ remote }: { remote: Pick<RemoteBot, 'connection' | 'host' | 'reach' | 'bot'> }) {
  const { t } = useT()
  const now = useNow()
  const { connection: c, host, reach, bot } = remote
  useQuotaWatch(reach === 'quota' ? (c?.id ?? null) : null)
  if (reach === 'live' || reach === 'ended' || !(reach in LINES)) return null
  const at = validTime(c?.lastSeenAt)
  const seen = reach === 'unreachable' && at !== null ? relativeTime(at / 1000, now) : null
  return (
    <div className={reach === 'connecting' ? 'gs-state is-calm' : 'gs-state'} role="status">
      <span className="gs-state-text">
        {t(LINES[reach], { host, limit: bot?.dailyLimit ?? 0 })}
        {seen && ` ${t('guest.state.seen', { when: seen })}`}
        {reach === 'unreachable' && ` ${t('guest.state.again')} ${t(c?.door === 'public' ? 'guest.state.maybeOff' : 'guest.state.checkTailscale')}`}
      </span>
      {c && CAN_RETRY.has(reach) && <Btn onClick={() => void window.nisso.guestRetry(c.id).catch(() => {})}>{t('guest.state.retry')}</Btn>}
    </div>
  )
}

/** The host does not share this bot any more, only others, if any. */
export function GonePage({ connection }: { connection: ConnectionView }) {
  const { t } = useT()
  const nav = useNav()
  return (
    <section className="gs-ended" aria-labelledby="gs-gone-title">
      <span className="gs-ended-icon">
        <Lock size={22} strokeWidth={1.7} aria-hidden />
      </span>
      <h1 id="gs-gone-title" className="gs-ended-title">
        {t('guest.gone.title')}
      </h1>
      <p className="gs-ended-text">{t('guest.gone.text', { host: hostOf(connection) })}</p>
      <div className="gs-ended-actions">
        {connection.bots.map((b) => (
          <Btn key={b.share} onClick={() => nav.openBot(remoteBot(connection.id, b.share))}>
            {t('guest.conn.openBot', { name: b.name })}
          </Btn>
        ))}
        <PrimaryBtn
          onClick={() => {
            openConnections()
            openSettings(nav, 'sharing')
          }}
        >
          {t('guest.gone.connections')}
        </PrimaryBtn>
      </div>
    </section>
  )
}

/** 14: the access is over: the host took it back, this machine cannot open it any more, or it is no longer there. */
export function EndedPage({ connection }: { connection: ConnectionView | null }) {
  const { t } = useT()
  const nav = useNav()
  const [asking, setAsking] = useState(false)
  const host = hostOf(connection)
  const never = connection !== null && neverJoined(connection)
  return (
    <section className="gs-ended" aria-labelledby="gs-ended-title">
      <span className="gs-ended-icon">
        <Lock size={22} strokeWidth={1.7} aria-hidden />
      </span>
      <h1 id="gs-ended-title" className="gs-ended-title">
        {never ? t('guest.wait.refused') : connection ? t('guest.ended.title', { host }) : t('guest.ended.titleUnknown')}
      </h1>
      <p className="gs-ended-text">{never ? t('guest.wait.refusedText') : connection ? t('guest.ended.text', { host }) : t('guest.ended.textGone')}</p>
      <div className="gs-ended-actions">
        {connection && <Btn onClick={() => setAsking(true)}>{t('guest.ended.remove')}</Btn>}
        <PrimaryBtn
          onClick={() => {
            openJoin()
            openSettings(nav, 'sharing')
          }}
        >
          {t('guest.ended.invite')}
        </PrimaryBtn>
      </div>
      {asking && connection && <ForgetDialog connection={connection} onClose={() => setAsking(false)} onGone={() => nav.navigate('home')} />}
    </section>
  )
}
