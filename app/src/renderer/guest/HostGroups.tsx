import { remoteBot, type ConnectionView } from '../../shared/sharing-guest'
import { useT } from '../i18n/I18nProvider'
import { useUnread } from '../sessions/unread'
import { useNav } from '../shell/Nav'
import '../shell/sidebar.css'
import { GuestAvatar } from './parts'
import { hostOf, neverJoined, useGuestConnections } from './useGuest'
import { SHORT_KEY } from './words'

const DOT: Partial<Record<ConnectionView['state'], string>> = { live: '', ended: ' is-down' }

/** Under the own bots: a group for each host, with the bots it lent. `chat`: whose conversation is on screen; null when a page is. */
export function HostGroups({ chat = null }: { chat?: string | null }) {
  const { list } = useGuestConnections()
  return list.filter((c) => c.state !== 'joining').map((c) => <HostGroup key={c.id} c={c} chat={chat} />)
}

function HostGroup({ c, chat }: { c: ConnectionView; chat: string | null }) {
  const { t } = useT()
  const nav = useNav()
  const unread = useUnread()
  const host = hostOf(c)
  const live = c.state === 'live'
  const title = t('guest.hostGroup', { host })
  const state = neverJoined(c) ? t('guest.short.never') : t(SHORT_KEY[c.state])
  const head = (
    <>
      <span className={`sb-conn gs-dot${DOT[c.state] ?? ' is-off'}`} role="img" aria-label={state} />
      <span className="gs-host-name">{title}</span>
      {!live && <span className="gs-host-state">{`· ${state}`}</span>}
    </>
  )
  return (
    <section className="gs-host" aria-label={title}>
      {live ? (
        <div className="sb-sec gs-host-head">{head}</div>
      ) : (
        // No bots may be known: the page of any of them tells what is the matter.
        <button type="button" className="sb-sec gs-host-head" onClick={() => nav.openBot(remoteBot(c.id, c.bots[0]?.share ?? '-'))}>
          {head}
        </button>
      )}
      {c.bots.map((b) => {
        const id = remoteBot(c.id, b.share)
        return (
          <button key={b.share} type="button" className={live ? 'sb-row sb-botbtn' : 'sb-row sb-botbtn gs-off'} aria-label={t('guest.botAt', { name: b.name, host })} aria-current={(chat === null ? nav.route === 'bots' && nav.bot === id : chat === id) ? 'true' : undefined} onClick={() => nav.openBot(id)}>
            <GuestAvatar bot={b} size={26} />
            <span className="sb-bot-text">
              <span className="sb-bot-name">{b.name}</span>
              <span className="sb-bot-role">{t('guest.runsAt', { host })}</span>
            </span>
            {unread.profiles.has(id) && <span className="unread-dot" role="img" aria-label={t('sessions.newReply')} />}
          </button>
        )
      })}
    </section>
  )
}
