import { AlertCircle, BookKey, Check, Circle, Clock, Plug, Send, Sparkles, SquareTerminal, type LucideIcon } from 'lucide-react'
import type { ReactNode } from 'react'
import { useState } from 'react'
import { adminErrorText } from '../../../../shared/admin'
import type { BotOverview, BotSection, OverviewRow, SetupStep } from '../../../../shared/bots'
import { useNav } from '../../../shell/Nav'
import { rowTime } from '../../../sessions/SessionList'
import { Btn, Group } from '../../../settings/ui'
import { useBotOverview } from '../../overview/useBotOverview'
import { CreatedBanner, CreatedTry, useJustCreated } from '../../create/CreatedBanner'
import { SectionFrame } from '../SectionFrame'
import type { BotMeta } from '../useBotMeta'
import { translateLive } from '../../../../shared/i18n/errors'
import type { RelativeT } from '../../../../shared/i18n/format'
import { useT } from '../../../i18n/I18nProvider'

const KIND_ICON: Partial<Record<OverviewRow['kind'], LucideIcon>> = {
  routine: Clock,
  skills: Sparkles,
  channel: Send,
  mcp: Plug,
  toolsets: SquareTerminal,
  keys: BookKey,
  approval: AlertCircle
}

function RowIcon({ row }: { row: OverviewRow }) {
  if (row.kind === 'task') return <span className="bp-ov-dot" aria-hidden="true" />
  if (row.kind === 'waiting') return <span className="bp-ov-bang">!</span>
  if (row.kind === 'paused') return <span className="bp-ov-hollow" aria-hidden="true" />
  const I = KIND_ICON[row.kind]
  return I ? <I size={14} strokeWidth={1.8} aria-hidden="true" /> : <Circle size={10} aria-hidden="true" />
}

const META_TONE = { ok: 'ok', danger: 'bad', warn: 'warn', muted: 'dim' } as const

const isMeta = (r: OverviewRow): boolean => r.kind === 'routine' || !!r.badge?.paused

function OvRow({ row, onAct }: { row: OverviewRow; onAct: (r: OverviewRow) => void }) {
  const { t } = useT()
  return (
    <div className="st-row bp-ov-row">
      <span className={`bp-ov-ico bp-ov-ico-${row.kind}`}>
        <RowIcon row={row} />
      </span>
      <span className="st-row-text">
        <span className="bp-ov-title">
          <span className="st-row-label">{row.title}</span>
          {row.badge && !isMeta(row) && <span className={`bp-chip bp-chip-${row.badge.tone}`}>{row.badge.text}</span>}
        </span>
        {row.sub && <span className="st-row-desc">{row.sub}</span>}
      </span>
      {row.badge && isMeta(row) && <span className={`st-meta st-meta-${META_TONE[row.badge.tone]}`}>{row.badge.text}</span>}
      {row.action &&
        (row.kind === 'skills' ? (
          <button type="button" className="st-link" onClick={() => onAct(row)}>
            {row.action.label}
          </button>
        ) : (
          <Btn onClick={() => onAct(row)}>{row.action.label}</Btn>
        ))}
    </div>
  )
}

/** The Hungarian article (a / az) before a number follows how the number is read. Only the hu strings use it. */
export const article = (n: number): string => (n === 1 || String(n).startsWith('5') || (n >= 1000 && n < 2000) || (n >= 1e6 && n < 2e6) ? 'az' : 'a')

/** The paused banner (BotCreate-16): counts the routines the pause actually stopped. */
export function pausedText(name: string, data: BotOverview | null, pausedJobs: number, t: RelativeT = translateLive): string {
  const channel = data?.reaches.some((r) => r.kind === 'channel' && r.badge)
  const parts = [channel ? t('bots.paused.channel') : '', pausedJobs > 0 ? t('bots.paused.jobs', { article: article(pausedJobs), count: pausedJobs }) : ''].filter(Boolean)
  const head = parts.length === 2 ? t('bots.paused.both', { a: parts[0], b: parts[1] }) : parts[0]
  return head ? t('bots.paused.textWith', { name, head }) : t('bots.paused.text', { name })
}

/** The count as a word up to seven ("Two steps left"). */
const WORD_KEYS = ['bots.overview.word.0', 'bots.overview.word.1', 'bots.overview.word.2', 'bots.overview.word.3', 'bots.overview.word.4', 'bots.overview.word.5', 'bots.overview.word.6', 'bots.overview.word.7']
const SETUP_HINT_KEYS: Record<SetupStep['key'], string> = {
  role: 'bots.setupHint.role',
  soul: 'bots.setupHint.soul',
  model: 'bots.setupHint.model',
  tools: 'bots.setupHint.tools',
  channel: 'bots.setupHint.channel',
  routine: 'bots.setupHint.routine',
  chat: 'bots.setupHint.chat'
}
const SETUP_BTN: Record<SetupStep['key'], { labelKey: string; primary?: boolean }> = {
  role: { labelKey: 'bots.setupBtn.write' },
  soul: { labelKey: 'bots.setupBtn.write', primary: true },
  model: { labelKey: 'bots.wizard.summary.setUp' },
  tools: { labelKey: 'bots.wizard.summary.setUp' },
  channel: { labelKey: 'bots.setupBtn.connect' },
  routine: { labelKey: 'pages.cron.new' },
  chat: { labelKey: 'bots.setupBtn.try', primary: true }
}

function SetupRow({ s, meta, onSection, onChat }: { s: SetupStep; meta: BotMeta; onSection: (x: BotSection) => void; onChat: () => void }) {
  const { t } = useT()
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const btn = SETUP_BTN[s.key]
  const desc = s.done ? (s.key === 'role' ? [meta.displayName, meta.role].filter(Boolean).join(' · ') : s.sub) : t(SETUP_HINT_KEYS[s.key])
  const go = () => (s.key === 'chat' ? onChat() : onSection(s.section))
  const runNow = async () => {
    if (!s.job) return
    setBusy(true)
    setMsg(null)
    try {
      await window.nisso.cronTrigger(s.job.id, s.job.profile)
      setMsg({ ok: true, text: t('bots.gateway.started') })
    } catch (e) {
      setMsg({ ok: false, text: adminErrorText(e) || t('bots.gateway.startFailed') })
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="st-row bp-ov-row">
      <span className={s.done ? 'bp-ov-ico bp-ov-ico-done' : 'bp-ov-ico'}>{s.done ? <Check size={14} strokeWidth={2} aria-hidden="true" /> : <Circle size={12} aria-hidden="true" />}</span>
      <span className="st-row-text">
        <span className="st-row-label">{s.label}</span>
        {desc && <span className="st-row-desc">{desc}</span>}
        {msg && <span className={msg.ok ? 'st-row-desc' : 'st-row-desc st-note-bad'} role={msg.ok ? 'status' : 'alert'}>{msg.text}</span>}
      </span>
      {s.done ? (
        s.job && (
          <Btn disabled={busy} onClick={() => void runNow()}>
            {t('bots.setupBtn.runNow')}
          </Btn>
        )
      ) : btn.primary ? (
        <button type="button" className="bp-primary" onClick={go}>
          {t(btn.labelKey)}
        </button>
      ) : (
        <Btn onClick={go}>{t(btn.labelKey)}</Btn>
      )}
    </div>
  )
}

export function OverviewSection({ meta, onSection, onResume, conversations }: { meta: BotMeta; onSection: (s: BotSection) => void; onResume: () => void; conversations?: number }) {
  const { t: tr } = useT()
  const nav = useNav()
  const ov = useBotOverview(meta.name)
  const data: BotOverview | null = ov.data
  const act = (r: OverviewRow) => {
    const t = r.action?.target
    if (!t) return
    if ('section' in t) onSection(t.section)
    else if ('session' in t) nav.openSession(t.session, t.profile)
    else nav.navigate('inbox')
  }
  const link = (label: string, section: BotSection): ReactNode => (
    <button type="button" className="st-link" onClick={() => onSection(section)}>
      {label}
    </button>
  )
  const fresh = !!useJustCreated(meta.name)
  const paused = meta.group === 'paused'
  const left = data?.setup ? data.setup.filter((s) => !s.done).length : 0
  const startChat = () => nav.openSession('', meta.name)
  const banner: ReactNode = paused ? (
    <div className="bp-banner bp-banner-warn">
      <span>{pausedText(meta.displayName, data, meta.life?.pausedJobs.length ?? 0, tr)}</span>
      <Btn onClick={onResume}>{tr('bots.actions.resume')}</Btn>
    </div>
  ) : fresh ? null : data?.setup && left > 0 ? (
    <div className="bp-banner bp-banner-info">
      <span>
        {tr('bots.overview.notSetUp', { name: meta.displayName, word: left < WORD_KEYS.length ? tr(WORD_KEYS[left]) : String(left), count: left })}
      </span>
    </div>
  ) : data?.partial ? (
    <div className="bp-banner bp-banner-muted">{tr('bots.overview.partial')}</div>
  ) : null

  const body = (): ReactNode => {
    if (ov.failed && !data) return <p className="st-note">{tr('bots.usage.loadFailed')} <button type="button" className="st-link" onClick={ov.reload}>{tr('bots.progress.retry')}</button></p>
    if (!data) return <p className="st-note">{tr('common.loading')}</p>
    const groups: { title: string; rows: OverviewRow[]; action?: ReactNode; empty?: string }[] = [
      // The paused banner already says it and holds the one Resume.
      { title: tr('bots.overview.now'), rows: paused ? data.now.filter((r) => r.kind !== 'paused') : data.now },
      { title: tr('bots.panel.does'), rows: data.does, action: link(tr('bots.overview.cronLink'), 'cron'), empty: tr('bots.overview.doesEmpty') },
      { title: tr('bots.panel.reaches'), rows: data.reaches, action: link(tr('bots.panel.settingsLink'), 'messaging'), empty: tr('bots.overview.noChannel') },
      { title: tr('bots.panel.asksBefore'), rows: data.asksBefore, action: link(tr('bots.panel.toolsLink'), 'tools') }
    ]
    return (
      <>
        {data.setup && (
          <Group title={tr('bots.wizard.summary.setUp')} desc={tr('bots.overview.setupProgress', { done: data.setup.length - left, left })}>
            {data.setup.map((s) => (
              <SetupRow key={s.key} s={s} meta={meta} onSection={onSection} onChat={startChat} />
            ))}
          </Group>
        )}
        <CreatedTry profile={meta.name} />
        {groups.map((g) =>
          g.rows.length === 0 && !g.empty ? null : (
            <Group key={g.title} title={g.title} action={g.action}>
              {g.rows.length === 0 ? <p className="st-note">{g.empty}</p> : g.rows.map((r, i) => <OvRow key={`${r.kind}-${i}`} row={r} onAct={act} />)}
            </Group>
          )
        )}
        {data.recent.length > 0 && (
          <Group title={tr('bots.panel.recent')} action={link(conversations ? tr('bots.overview.allCount', { count: conversations }) : tr('bots.overview.all'), 'conversations')}>
            {data.recent.map((s) => (
              <div className="st-row bp-recent-row" key={s.id}>
                <span className="bp-recent-chev" aria-hidden="true">›</span>
                <span className="st-row-text">
                  <button type="button" className="bp-linkrow" onClick={() => nav.openSession(s.id, meta.name)}>
                    {s.title || tr('bots.row.chat')}
                  </button>
                </span>
                <span className="st-meta">{rowTime(s.lastActive)}</span>
              </div>
            ))}
          </Group>
        )}
      </>
    )
  }

  return (
    <SectionFrame
      title={tr('bots.section.overview')}
      intro={tr('bots.overview.intro')}
      banner={
        <>
          <CreatedBanner profile={meta.name} />
          {banner}
        </>
      }
    >
      {body()}
    </SectionFrame>
  )
}
