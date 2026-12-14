import { Cable, ChevronRight, Clock, KeyRound, LayoutGrid, Send, Sparkles } from 'lucide-react'
import type { ReactNode } from 'react'
import type { BotOverview, BotSection, OverviewRow } from '../../../shared/bots'
import { useNav } from '../../shell/Nav'
import { messageTime } from '../../ui/messageTime'
import { BotActionsMenu } from '../actions/BotActionsMenu'
import { BotAvatar } from '../BotAvatar'
import { useBotOverview } from '../overview/useBotOverview'
import { BotDot } from './BotRow'
import { statusLine, type BotRowData } from './botRows'
import { formatNumber } from '../../../shared/i18n/format'
import type { Lang } from '../../../shared/i18n'
import type { RelativeT } from '../../../shared/i18n/format'
import { useT } from '../../i18n/I18nProvider'

const STATE_LABEL_KEYS = { working: 'bots.group.working', stuck: 'bots.group.stuck', idle: 'bots.group.idle', asleep: 'bots.group.asleep', paused: 'bots.group.paused' } as const
const ICON_PROPS = { size: 13, strokeWidth: 2, 'aria-hidden': true } as const

function iconFor(kind: OverviewRow['kind']): ReactNode {
  switch (kind) {
    case 'routine':
      return <Clock {...ICON_PROPS} />
    case 'skills':
      return <Sparkles {...ICON_PROPS} />
    case 'channel':
      return <Send {...ICON_PROPS} />
    case 'mcp':
      return <Cable {...ICON_PROPS} />
    case 'toolsets':
      return <LayoutGrid {...ICON_PROPS} />
    case 'keys':
      return <KeyRound {...ICON_PROPS} />
    case 'approval':
      return '!'
    default:
      return '·'
  }
}

const fixed = (n: number, d: number, lang: Lang): string => formatNumber(n, lang, { minimumFractionDigits: d, maximumFractionDigits: d })

function tokens(n: number, lang: Lang): string {
  if (n >= 1_000_000) return `${fixed(n / 1_000_000, 1, lang)} M`
  if (n >= 1000) return `${Math.round(n / 1000)}k`
  return String(n)
}

function weekLine(w: NonNullable<BotOverview['week']>, t: RelativeT, lang: Lang): string {
  const parts = [t('bots.overview.week.turns', { count: w.turns }), t('bots.overview.week.tokens', { tokens: tokens(w.tokens, lang) }), t('bots.overview.week.toolCalls', { count: w.toolCalls })]
  if (w.cost !== null) parts.push(`$${fixed(w.cost, 2, lang)}`)
  return parts.join(' · ')
}

function Row({ row, dim }: { row: OverviewRow; dim?: boolean }) {
  const muted = !row.sub && !row.badge && !!row.empty
  return (
    <div className="bl-orow">
      <span className="bl-orow-ico">{iconFor(row.kind)}</span>
      <span className="bl-orow-text">
        <span className={dim || muted ? 'bl-orow-t is-dim' : 'bl-orow-t'}>{row.title}</span>
        {row.sub && <span className="bl-orow-d">{row.sub}</span>}
      </span>
      {row.badge && <span className={`bl-orow-m is-${row.badge.tone}`}>{row.badge.text}</span>}
    </div>
  )
}

function Block({ title, link, onLink, children }: { title: string; link?: string; onLink?: () => void; children: ReactNode }) {
  return (
    <div className="bl-block">
      <div className="bl-block-head">
        <b>{title}</b>
        <span style={{ flex: 1 }} />
        {link && (
          <button type="button" className="bl-link" onClick={onLink}>
            {link}
          </button>
        )}
      </div>
      <div className="bl-block-rows">{children}</div>
    </div>
  )
}

interface Props {
  row: BotRowData
  onClose(): void
}

/** The list's right-hand panel: who the bot is, what it does now, can reach and asks before (existing calls only). */
export function OverviewPanel({ row, onClose }: Props) {
  const { t, i18n } = useT()
  const lang = i18n.language as Lang
  const nav = useNav()
  const { data, sessionCount, daily } = useBotOverview(row.name)
  const sl = statusLine(row)
  const deep = (section: BotSection) => () => nav.openBot(row.name, section)
  const waiting = data?.now.filter((r) => r.kind === 'waiting') ?? []
  const peak = Math.max(1, ...daily)
  const bars = daily.slice(-7)

  return (
    <aside className="bl-panel" aria-label={t('bots.panel.label')}>
      <div className="bl-panel-head">
        <span className="bl-ava">
          <BotAvatar profile={row.name} label={row.displayName} size={40} />
          <BotDot tone={sl.tone} />
        </span>
        <div className="bl-panel-who">
          <b>{row.displayName}</b>
          {row.meta.role && <span>{row.meta.role}</span>}
        </div>
        <button type="button" className="bl-x" aria-label={t('bots.progress.close')} onClick={onClose}>
          ×
        </button>
      </div>
      <div className="bl-panel-actions">
        <button type="button" className="btn bl-act" onClick={() => nav.openSession('', row.name)}>
          {t('sessions.new')}
        </button>
        <button type="button" className="bl-act2" onClick={() => nav.openBot(row.name)}>
          {t('bots.panel.botPage')}
        </button>
        <BotActionsMenu bot={{ name: row.name, displayName: row.displayName }} paused={!!row.life?.paused} placement="panel" />
      </div>
      <div className="bl-panel-body">
        <div className="bl-now">
          <span className={`bl-now-state is-${sl.tone}`}>
            <i />
            {t(STATE_LABEL_KEYS[sl.tone])}
            {sl.tone === 'working' && row.lastActive ? ` · ${messageTime(row.lastActive)}` : ''}
          </span>
          <span className="bl-now-task">{(sl.tone === 'working' || sl.tone === 'stuck') && row.task ? row.task : sl.text}</span>
          {sl.tone === 'stuck' && waiting[0]?.action && (
            <button type="button" className="bl-now-link" onClick={() => nav.navigate('inbox')}>
              {t('bots.panel.answerInInbox')}
            </button>
          )}
        </div>
        {waiting.map((w) => (
          <div key={w.action && 'inbox' in w.action.target ? w.action.target.inbox : w.title} className="bl-waitcard">
            <span>{w.title}</span>
            <button type="button" onClick={() => nav.navigate('inbox')}>
              {w.action?.label ?? t('bots.overview.review')}
            </button>
          </div>
        ))}
        {!data ? null : (
          <>
            <Block title={t('bots.panel.does')} link={t('bots.panel.cronLink')} onLink={deep('cron')}>
              {data.does.slice(0, 3).map((r, i) => (
                <Row key={i} row={r} />
              ))}
            </Block>
            <Block title={t('bots.panel.reaches')} link={t('bots.panel.settingsLink')} onLink={deep('messaging')}>
              {data.reaches.slice(0, 4).map((r, i) => (
                <Row key={i} row={r} />
              ))}
            </Block>
            <Block title={t('bots.panel.asksBefore')} link={t('bots.panel.toolsLink')} onLink={deep('tools')}>
              {data.asksBefore.slice(0, 1).map((r, i) => (
                <Row key={i} row={r} />
              ))}
            </Block>
            {data.week && (
              <Block title={t('bots.panel.last7')} link={t('bots.panel.usageLink')} onLink={deep('usage')}>
                <div className="bl-orow">
                  <span className="bl-orow-ico">$</span>
                  <span className="bl-orow-text">
                    <span className="bl-orow-t">{weekLine(data.week, t, lang)}</span>
                  </span>
                </div>
                {bars.length > 0 && (
                  <div className="bl-bars" aria-hidden="true">
                    {bars.map((v, i) => (
                      <span key={i} style={{ height: `${5 + Math.round((v / peak) * 20)}px` }} />
                    ))}
                  </div>
                )}
              </Block>
            )}
            {data.recent.length > 0 && (
              <Block title={t('bots.panel.recent')} link={`${t('bots.list.filter.all')}${sessionCount !== null ? ` (${sessionCount}${sessionCount >= 50 ? '+' : ''})` : ''} ›`} onLink={deep('conversations')}>
                {data.recent.map((s) => (
                  <button key={s.id} type="button" className="bl-orow bl-orow-btn" onClick={() => nav.openSession(s.id, row.name)}>
                    <span className="bl-orow-ico">
                      <ChevronRight size={13} strokeWidth={2} aria-hidden="true" />
                    </span>
                    <span className="bl-orow-text">
                      <span className="bl-orow-t">{s.title}</span>
                    </span>
                    {s.lastActive > 0 && <span className="bl-orow-m">{messageTime(s.lastActive)}</span>}
                  </button>
                ))}
              </Block>
            )}
            {data.partial && <p className="bl-partial">{t('bots.panel.partial')}</p>}
          </>
        )}
      </div>
    </aside>
  )
}
