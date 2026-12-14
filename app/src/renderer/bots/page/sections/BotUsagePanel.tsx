import { useEffect, useMemo, useState } from 'react'
import type { BotUsage } from '../../../../shared/admin'
import { adminErrorText } from '../../../../shared/admin'
import { useBotNames } from '../../../hooks/useBotNames'
import { openSettings } from '../../../settings/sectionStore'
import { Btn, Group, Row, Seg } from '../../../settings/ui'
import { useNav } from '../../../shell/Nav'
import { formatCost, padDaily } from '../../UsagePanel'
import './bot-usage.css'
import type { Lang } from '../../../../shared/i18n'
import { formatNumber } from '../../../../shared/i18n/format'
import { shortDate } from '../../../cron/dateLabels'
import { useT } from '../../../i18n/I18nProvider'

type Days = 7 | 30

const fixed = (n: number, d: number, lang: Lang): string => formatNumber(n, lang, { minimumFractionDigits: d, maximumFractionDigits: d })

function Bars({ daily, days }: { daily: BotUsage['daily']; days: Days }) {
  const { t, i18n } = useT()
  const lang = i18n.language as Lang
  const cells = padDaily(daily, days)
  const max = Math.max(...cells.map((c) => c.tokens), 0)
  const first = cells[0]?.date ?? ''
  const from = first ? shortDate(new Date(first + 'T00:00:00').getTime(), lang) : ''
  return (
    <div className="bu-chart">
      <div className={days === 7 ? 'bu-bars bu-bars-7' : 'bu-bars bu-bars-30'}>
        {cells.map((c) => (
          <div
            key={c.date}
            className={c.tokens === 0 ? 'bu-bar is-empty' : 'bu-bar'}
            title={t('bots.usage.barTitle', { date: c.date, tokens: formatNumber(c.tokens, lang) })}
            style={{ height: c.tokens === 0 ? 2 : Math.max(8, Math.round((c.tokens / max) * 100)) + '%' }}
          />
        ))}
      </div>
      <div className="bu-axis" aria-hidden="true">
        <span>{from}</span>
        <span>{t('bots.usage.today')}</span>
      </div>
    </div>
  )
}

const compact = (n: number, lang: Lang): string => (n >= 1_000_000 ? fixed(n / 1_000_000, 1, lang) + ' M' : n >= 1000 ? Math.round(n / 1000) + 'k' : String(n))

/** Bots › Usage: this bot's rounds, tool calls, tokens and estimated cost for the last 7 or 30 days. */
export function BotUsagePanel({ profile }: { profile: string }) {
  const { t, i18n } = useT()
  const lang = i18n.language as Lang
  const nf = { format: (n: number) => formatNumber(n, lang) }
  const nav = useNav()
  const [days, setDays] = useState<Days>(7)
  const [rows, setRows] = useState<BotUsage[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const nameOf = useBotNames()

  useEffect(() => {
    let live = true
    setRows(null)
    setError(null)
    Promise.resolve()
      .then(() => window.nisso.usage(days))
      .then((r) => live && setRows(r ?? []))
      .catch((e) => live && (setRows([]), setError(adminErrorText(e) || t('bots.usage.loadFailed'))))
    return () => {
      live = false
    }
  }, [days])

  const mine = useMemo(() => (rows ?? []).find((r) => r.profile === profile) ?? null, [rows, profile])
  const noCost = !!mine && !mine.failed && mine.costUsd === 0 && mine.sessions > 0
  const tile = (l: string, v: string, d: string) => (
    <div className="bu-tile" key={l}>
      <span className="bu-tile-l">{l}</span>
      <b className="bu-tile-v">{v}</b>
      <span className="bu-tile-d">{d}</span>
    </div>
  )

  return (
    <div className="bu">
      <Group title={t('bots.usage.period')}>
        <Row label={t('bots.botUsage.showLast')}>
          <Seg
            label={t('bots.usage.period')}
            value={days}
            onChange={setDays}
            options={[
              { value: 7, label: t('bots.usage.days', { count: 7 }) },
              { value: 30, label: t('bots.usage.days', { count: 30 }) }
            ]}
          />
        </Row>
      </Group>
      {error && (
        <p className="st-note st-note-bad" role="alert">
          {error}
        </p>
      )}
      {rows !== null && !mine && !error && <p className="st-note">{t('bots.usage.noData')}</p>}
      {mine?.failed && <p className="st-note">{t('bots.usage.loadFailed')}</p>}
      {mine && !mine.failed && (
        <>
          <section className="st-group" aria-label={nameOf(profile)}>
            <div className="st-group-head">
              <span className="st-group-text">
                <b>{nameOf(profile)}</b>
              </span>
            </div>
            <div className="bu-tiles">
              {tile(t('bots.usage.colRounds'), nf.format(mine.sessions), t('bots.botUsage.pastDays', { count: days }))}
              {tile(t('bots.usage.colToolCalls'), nf.format(mine.toolCalls), mine.sessions > 0 ? t('bots.botUsage.perRound', { n: fixed(mine.toolCalls / mine.sessions, 1, lang) }) : '–')}
              {tile(t('bots.usage.colTokens'), compact(mine.tokens, lang), t('bots.botUsage.inOut'))}
              {tile(t('bots.usage.colCost'), formatCost(mine.costUsd).replace('.', fixed(0, 1, lang).charAt(1)), t('bots.botUsage.estimated'))}
            </div>
          </section>
          <Group title={t('bots.usage.colDaily')} desc={t('bots.botUsage.dailyDesc')}>
            <Bars daily={mine.daily} days={days} />
          </Group>
        </>
      )}
      <Group title={t('bots.botUsage.compare')}>
        <Row label={t('bots.botUsage.allBots')} desc={t('bots.botUsage.allBotsDesc')}>
          <Btn onClick={() => openSettings(nav, 'usage')}>{t('bots.botUsage.settingsLink')}</Btn>
        </Row>
      </Group>
      {noCost && <p className="st-note">{t('bots.usage.noCost')}</p>}
    </div>
  )
}
