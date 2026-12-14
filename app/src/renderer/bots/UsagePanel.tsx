import { useEffect, useMemo, useState } from 'react'
import type { BotUsage } from '../../shared/admin'
import { adminErrorText } from '../../shared/admin'
import { useBotNames, useBots } from '../hooks/useBotNames'
import './usage.css'
import { useT } from '../i18n/I18nProvider'
import type { Lang } from '../../shared/i18n'
import { formatNumber } from '../../shared/i18n/format'

type Days = 7 | 30

const ymd = (d: Date): string => [d.getFullYear(), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')].join('-')

/** `days` local calendar days ending today, each with that day's tokens (0 when the bot had no round). */
export function padDaily(daily: BotUsage['daily'], days: number, now: Date = new Date()): { date: string; tokens: number }[] {
  const by = new Map(daily.map((d) => [d.date, d.tokens]))
  return Array.from({ length: days }, (_, i) => {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - (days - 1 - i))
    const date = ymd(d)
    return { date, tokens: by.get(date) ?? 0 }
  })
}

export const formatCost = (usd: number): string => (usd > 0 ? '$' + usd.toFixed(usd < 1 ? 3 : 2) : '–')

function Bars({ daily, days }: { daily: BotUsage['daily']; days: Days }) {
  const { t, i18n } = useT()
  const nf = { format: (n: number) => formatNumber(n, i18n.language as Lang) }
  const cells = padDaily(daily, days)
  const max = Math.max(...cells.map((c) => c.tokens), 0)
  return (
    <div className="bu-bars" aria-hidden="true">
      {cells.map((c) => (
        <div
          key={c.date}
          className={c.tokens === 0 ? 'bu-bar is-empty' : 'bu-bar'}
          title={t('bots.usage.barTitle', { date: c.date, tokens: nf.format(c.tokens) })}
          style={{ height: c.tokens === 0 ? 1 : Math.max(8, Math.round((c.tokens / max) * 100)) + '%' }}
        />
      ))}
    </div>
  )
}

/** Bots > Usage: per-bot rounds, tool calls, tokens and estimated cost for the last 7 or 30 days. */
export function UsagePanel({ profile }: { profile: string }) {
  const { t, i18n } = useT()
  const nf = { format: (n: number) => formatNumber(n, i18n.language as Lang) }
  const [days, setDays] = useState<Days>(7)
  const [rows, setRows] = useState<BotUsage[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const nameOf = useBotNames()
  const known = useBots()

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

  const shown = useMemo(() => {
    const names = new Set(known.map((b) => b.name))
    return (rows ?? []).filter((r) => r.profile !== 'default' && (names.size === 0 || names.has(r.profile)))
  }, [rows, known])
  const ok = shown.filter((r) => !r.failed)
  const sum = (f: (r: BotUsage) => number) => ok.reduce((n, r) => n + f(r), 0)
  const totalCost = sum((r) => r.costUsd)
  const noCost = ok.some((r) => r.costUsd === 0 && r.sessions > 0)

  return (
    <div className="bu">
      <div className="bu-head">
        <div className="bu-seg" role="group" aria-label={t('bots.usage.period')}>
          {([7, 30] as const).map((d) => (
            <button key={d} type="button" className="btn-ghost" aria-pressed={days === d} onClick={() => setDays(d)}>
              {t('bots.usage.days', { count: d })}
            </button>
          ))}
        </div>
      </div>
      {error && (
        <p className="muted-line bs-msg-bad" role="alert">
          {error}
        </p>
      )}
      {rows === null ? null : shown.length === 0 ? (
        !error && <p className="muted-line">{t('bots.usage.noData')}</p>
      ) : (
        <table className="bu-table">
          <thead>
            <tr>
              <th scope="col">{t('bots.usage.colBot')}</th>
              <th scope="col">{t('bots.usage.colRounds')}</th>
              <th scope="col">{t('bots.usage.colToolCalls')}</th>
              <th scope="col">{t('bots.usage.colTokens')}</th>
              <th scope="col">{t('bots.usage.colCost')}</th>
              <th scope="col" className="bu-spark">
                {t('bots.usage.colDaily')}
              </th>
            </tr>
          </thead>
          <tbody>
            {shown.map((r) => (
              <tr key={r.profile} className={r.profile === profile ? 'bu-self' : undefined}>
                <td>{nameOf(r.profile)}</td>
                {r.failed ? (
                  <td colSpan={5} className="muted-line">
                    {t('bots.usage.loadFailed')}
                  </td>
                ) : (
                  <>
                    <td>{nf.format(r.sessions)}</td>
                    <td>{nf.format(r.toolCalls)}</td>
                    <td>{nf.format(r.tokens)}</td>
                    <td>{formatCost(r.costUsd)}</td>
                    <td className="bu-spark">
                      <Bars daily={r.daily} days={days} />
                    </td>
                  </>
                )}
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr>
              <td>{t('bots.usage.total')}</td>
              <td>{nf.format(sum((r) => r.sessions))}</td>
              <td>{nf.format(sum((r) => r.toolCalls))}</td>
              <td>{nf.format(sum((r) => r.tokens))}</td>
              <td>{formatCost(totalCost)}</td>
              <td />
            </tr>
          </tfoot>
        </table>
      )}
      {noCost && <p className="muted-line bu-note">{t('bots.usage.noCost')}</p>}
    </div>
  )
}
