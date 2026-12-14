import { useEffect, useMemo, useState } from 'react'
import type { BotUsage, UsageWindow } from '../../shared/admin'
import { adminErrorText } from '../../shared/admin'
import type { Lang } from '../../shared/i18n'
import { formatNumber } from '../../shared/i18n/format'
import { useT } from '../i18n/I18nProvider'
import { padDaily } from '../bots/UsagePanel'
import { botNamesOf, useBots } from '../hooks/useBotNames'
import { pickPlan, remainingText } from '../shell/SubscriptionUsage'
import { Avatar, Group, Note, Row, Seg } from './ui'

type Days = 7 | 30
const fixed = (x: number, d: number, lang: Lang): string => formatNumber(x, lang, { minimumFractionDigits: d, maximumFractionDigits: d })

/** 1.4 M above a million, else 820k. */
export const formatTokens = (n: number, lang: Lang = 'en'): string =>
  n >= 1_000_000 ? fixed(n / 1_000_000, 1, lang) + ' M' : n >= 1000 ? Math.round(n / 1000) + 'k' : formatNumber(n, lang)
/** "$14.20"; a dash when the provider reports no cost. */
export const formatUsd = (usd: number, lang: Lang = 'en'): string => (usd > 0 ? '$' + fixed(usd, 2, lang) : '–')

function Bars({ daily, days, lang }: { daily: BotUsage['daily']; days: Days; lang: Lang }) {
  const { t } = useT()
  const cells = padDaily(daily, days)
  const max = Math.max(...cells.map((c) => c.tokens), 0)
  return (
    <span className="st-bars st-w84" aria-hidden="true">
      {cells.map((c) => (
        <span
          key={c.date}
          className={c.tokens === 0 ? 'st-bar st-bar-empty' : 'st-bar'}
          title={t('settings.usage.barTitle', { date: c.date, tokens: formatNumber(c.tokens, lang) })}
          style={{ width: days === 7 ? 8 : 2, height: c.tokens === 0 ? 1 : 3 + Math.round((c.tokens / max) * 15) }}
        />
      ))}
    </span>
  )
}

const WINDOW_LABEL_KEYS: Record<string, string> = {
  'Current session': 'settings.usage.window.session',
  'Current week': 'settings.usage.window.week',
  'Opus week': 'settings.usage.window.opusWeek',
  'Sonnet week': 'settings.usage.window.sonnetWeek'
}

/** Usage: the period switch, the per-bot table with a totals row and the subscription windows. */
export function UsageSection() {
  const { t, i18n } = useT()
  const lang = i18n.language as Lang
  const nf = { format: (n: number) => formatNumber(n, lang) }
  const [days, setDays] = useState<Days>(7)
  const [rows, setRows] = useState<BotUsage[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [windows, setWindows] = useState<UsageWindow[]>([])
  const bots = useBots()
  const nameOf = botNamesOf(bots)

  useEffect(() => {
    let live = true
    setRows(null)
    setError(null)
    Promise.resolve()
      .then(() => window.nisso.usage(days))
      .then((r) => live && setRows(r ?? []))
      .catch((e) => live && (setRows([]), setError(adminErrorText(e) || t('settings.usage.loadFailed'))))
    return () => {
      live = false
    }
  }, [days])

  useEffect(() => {
    let live = true
    Promise.resolve()
      .then(() => window.nisso.adminModelOptions('default'))
      .then((o) => live && setWindows(pickPlan(o?.providers ?? [])?.usage ?? []))
      .catch(() => {})
    return () => {
      live = false
    }
  }, [])

  const shown = useMemo(() => {
    const known = new Set(bots.map((b) => b.name))
    return (rows ?? []).filter((r) => known.size === 0 || known.has(r.profile)).sort((a, b) => b.tokens - a.tokens || a.profile.localeCompare(b.profile))
  }, [rows, bots])
  const ok = shown.filter((r) => !r.failed)
  const sum = (f: (r: BotUsage) => number) => ok.reduce((n, r) => n + f(r), 0)
  const noCost = ok.some((r) => r.costUsd === 0 && r.sessions > 0)
  const rank = (w: UsageWindow) => (w.scope === 'model' ? 2 : /session|hour/i.test(w.label) ? 0 : 1)
  const sorted = [...windows].sort((a, b) => rank(a) - rank(b))

  return (
    <>
      <Group title={t('settings.usage.period')}>
        <Row label={t('settings.usage.showLast')}>
          <Seg
            label={t('settings.usage.period')}
            value={days}
            onChange={setDays}
            options={[
              { value: 7 as Days, label: t('settings.usage.days', { count: 7 }) },
              { value: 30 as Days, label: t('settings.usage.days', { count: 30 }) }
            ]}
          />
        </Row>
      </Group>

      <Group title={t('settings.usage.perBot')} desc={t('settings.usage.perBotDesc')}>
        {error && (
          <Note tone="bad" role="alert">
            {error}
          </Note>
        )}
        {rows === null ? null : shown.length === 0 ? (
          !error && <Note>{t('settings.usage.noData')}</Note>
        ) : (
          <div className="st-tbl" role="table" aria-label={t('settings.usage.tableLabel')}>
            <div className="st-tr st-tr-head" role="row">
              <span className="st-td-bot" role="columnheader">
                {t('settings.usage.colBot')}
              </span>
              <span className="st-td st-w52" role="columnheader">
                {t('settings.usage.colRounds')}
              </span>
              <span className="st-td st-w64" role="columnheader">
                {t('settings.usage.colTokens')}
              </span>
              <span className="st-td st-w92" role="columnheader">
                {t('settings.usage.colToolCalls')}
              </span>
              <span className="st-td st-w84" role="columnheader">
                {t('settings.usage.colCost')}
              </span>
              <span className="st-td st-w84" role="columnheader">
                {t('settings.usage.colDaily')}
              </span>
            </div>
            {shown.map((r) => (
              <div key={r.profile} className="st-tr" role="row">
                <span className="st-td-bot" role="cell">
                  <Avatar profile={r.profile} label={nameOf(r.profile)} small />
                  {nameOf(r.profile)}
                </span>
                {r.failed ? (
                  <span className="st-meta" role="cell">
                    {t('settings.usage.loadFailed')}
                  </span>
                ) : (
                  <>
                    <span className="st-td st-w52" role="cell">
                      {nf.format(r.sessions)}
                    </span>
                    <span className="st-td st-w64" role="cell">
                      {formatTokens(r.tokens, lang)}
                    </span>
                    <span className="st-td st-w92" role="cell">
                      {nf.format(r.toolCalls)}
                    </span>
                    <span className="st-td st-w84" role="cell">
                      {formatUsd(r.costUsd, lang)}
                    </span>
                    <span role="cell">
                      <Bars daily={r.daily} days={days} lang={lang} />
                    </span>
                  </>
                )}
              </div>
            ))}
            <div className="st-tr st-tr-total" role="row">
              <span className="st-td-bot" role="cell">
                {t('settings.usage.total')}
              </span>
              <span className="st-td st-w52" role="cell">
                {nf.format(sum((r) => r.sessions))}
              </span>
              <span className="st-td st-w64" role="cell">
                {formatTokens(sum((r) => r.tokens), lang)}
              </span>
              <span className="st-td st-w92" role="cell">
                {nf.format(sum((r) => r.toolCalls))}
              </span>
              <span className="st-td st-w84" role="cell">
                {formatUsd(sum((r) => r.costUsd), lang)}
              </span>
              <span className="st-w84" role="cell" />
            </div>
          </div>
        )}
        {noCost && <Note>{t('settings.usage.noCost')}</Note>}
      </Group>

      {sorted.length > 0 && (
        <Group title={t('settings.usage.subscription')} desc={t('settings.usage.subscriptionDesc')}>
          {sorted.map((w) => {
            const left = remainingText(w.resetsAt)
            return <Row key={w.label} label={WINDOW_LABEL_KEYS[w.label] ? t(WINDOW_LABEL_KEYS[w.label]) : w.label} desc={left ? t('settings.usage.resetsIn', { time: left }) : undefined} meta={Math.round(w.usedPercent) + '%'} />
          })}
        </Group>
      )}
    </>
  )
}
