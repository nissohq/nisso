import { Plus } from 'lucide-react'
import { MAIN_BOT } from '../../shared/main-bot'
import { BotAvatar } from '../bots/BotAvatar'
import { BotList } from '../bots/BotList'
import { useT } from '../i18n/I18nProvider'
import { useBotList } from '../hooks/useBotNames'
import { SessionList } from '../sessions/SessionList'
import { useUnread } from '../sessions/unread'
import { BackBar } from './BackBar'
import { BotSettingsMenu, BotSettingsScreen, botSettingsSection } from './BotSettingsScreen'
import { Conversation } from './Conversation'
import { backTo, pushRoute, replaceRoute, type MobileRoute } from './routes'

type BotsRoute = Extract<MobileRoute, { tab: 'bots' }>
type View = NonNullable<BotsRoute['view']>
interface Props {
  route: BotsRoute
  /** Push navigation; defaults to pushing the hash. */
  onRoute?: (r: MobileRoute) => void
  /** In-app back to a parent; defaults to `backTo` (pops the entry when it was pushed from that parent). */
  onBack?: (parent: MobileRoute, ...same: MobileRoute[]) => void
  /** Bumps on every link reconnect (resume included): remounts the conversation. */
  resumeKey: number
}

const POLL_MS = 15_000

const SEGMENTS: [View, string][] = [['chat', 'mobile.bots.seg.chat'], ['runs', 'mobile.bots.seg.runs'], ['settings', 'shell.routes.settings']]

export function BotsScreen({ route, onRoute = pushRoute, onBack = backTo, resumeKey }: Props) {
  const { t } = useT()
  const list = useBotList(POLL_MS)
  const unread = useUnread().profiles
  const all = list.bots ?? []
  // The main assistant first, as in the sidebar.
  const bots = [...all.filter((b) => b.name === MAIN_BOT), ...all.filter((b) => b.name !== MAIN_BOT)]
  const loaded = list.bots !== null || list.failed

  if (!route.bot) {
    const props = { loaded, failed: list.failed, selected: null, unread, onSelect: (name: string) => onRoute({ tab: 'bots', bot: name }) }
    const groups = [
      ['mobile.bots.working', bots.filter((b) => b.state === 'working')],
      ['mobile.bots.stuck', bots.filter((b) => b.state === 'stuck')],
      ['mobile.bots.free', bots.filter((b) => b.state === 'idle')]
    ] as const
    return (
      <>
        <h1 className="m-title">{t('mobile.tabs.team')}</h1>
        {bots.length === 0 && <BotList {...props} bots={[]} />}
        {groups.map(
          ([labelKey, members]) =>
            members.length > 0 && (
              <section key={labelKey}>
                <h2 className="m-group">{t(labelKey)}</h2>
                <BotList {...props} bots={members} />
              </section>
            )
        )}
      </>
    )
  }

  const bot = route.bot
  const current = bots.find((b) => b.name === bot)
  if (!current) {
    if (!loaded) return <p className="muted-line sess-note">{t('common.loading')}</p>
    return (
      <>
        <BackBar label={t('mobile.tabs.team')} onBack={() => onBack({ tab: 'bots' })} />
        <p className="muted-line sess-note">{t('common.unavailable')}</p>
      </>
    )
  }

  // The main assistant's settings are the app's own (Tools > Settings).
  const segments = bot === MAIN_BOT ? SEGMENTS.filter(([v]) => v !== 'settings') : SEGMENTS
  const view: View = route.view && segments.some(([v]) => v === route.view) ? route.view : 'chat'
  const section = view === 'settings' ? botSettingsSection(route.section) : undefined
  if (section) return <BotSettingsScreen key={bot} bot={bot} section={section} onBack={() => onBack({ tab: 'bots', bot, view })} />
  if (route.session && view !== 'settings') {
    return (
      <Conversation
        profile={bot}
        session={route.session === 'new' ? undefined : route.session}
        resumeKey={resumeKey}
        backLabel={current.displayName}
        // The parent is the segment list this conversation was opened from (#/bots/<b> is the same screen as its chat
        // segment), so the in-app back pops to the same entry as history back.
        onBack={() => onBack({ tab: 'bots', bot, view }, ...(view === 'chat' ? [{ tab: 'bots' as const, bot }] : []))}
        onCreated={(session) => replaceRoute({ tab: 'bots', bot, view, session })}
      />
    )
  }

  return (
    <div className="m-bot">
      <BackBar label={t('mobile.tabs.team')} onBack={() => onBack({ tab: 'bots' })} />
      <header className="m-bot-head">
        <BotAvatar profile={bot} label={current.displayName} size={52} state={current.state} />
        <div>
          <h1 className="m-title">{current.displayName}</h1>
          <p className="muted-line m-bot-task">{current.task || t('mobile.bots.idle')}</p>
        </div>
      </header>
      {view === 'chat' && (
        <button type="button" className="m-btn m-btn-primary m-wide" onClick={() => onRoute({ tab: 'bots', bot, view: 'chat', session: 'new' })}>
          <Plus size={18} strokeWidth={2} aria-hidden="true" /> {t('shell.newChat')}
        </button>
      )}
      <div className="m-seg" role="tablist" aria-label={t('mobile.bots.views')}>
        {segments.map(([v, label]) => (
          <button key={v} type="button" role="tab" className="m-seg-btn" aria-selected={view === v} onClick={() => onRoute({ tab: 'bots', bot, view: v })}>
            {t(label)}
          </button>
        ))}
      </div>
      {view === 'settings' ? (
        <BotSettingsMenu onPick={(section) => onRoute({ tab: 'bots', bot, view, section })} />
      ) : (
        <SessionList
          key={view}
          profile={bot}
          automatic={view === 'runs'}
          hideNew
          detailed
          selectedId={null}
          onSelect={(id) => onRoute({ tab: 'bots', bot, view, session: id })}
        />
      )}
    </div>
  )
}
