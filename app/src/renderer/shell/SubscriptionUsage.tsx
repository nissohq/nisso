import { useEffect, useState } from 'react'
import type { ModelProviderOption, UsageWindow } from '../../shared/admin'
import { liveLang, translateLive } from '../../shared/i18n/errors'
import { formatDate, formatTime } from '../../shared/i18n/format'
import { isClaude, pickPlan, sortWindows, timeLeft, usageLevel, WINDOW_LABEL_KEYS, WINDOW_SHORT_KEYS } from '../../shared/usage'
import { useT } from '../i18n/I18nProvider'
import { ProviderLogo } from '../lib/providerLogos'

export { pickPlan }

const POLL_MS = 120_000
/** The engine refreshes the usage cache in the background after a read: look again soon after the first. */
const FIRST_RETRY_MS = 20_000

/** "18:40" today, "tomorrow 9:00 AM", else "Sun 11:00 PM". */
export function resetText(iso: string | null, now = new Date()): string {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  const lang = liveLang()
  const time = formatTime(d, lang)
  const day = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime()
  const diff = Math.round((day(d) - day(now)) / 86_400_000)
  if (diff <= 0) return time
  if (diff === 1) return translateLive('shell.usage.tomorrow', { time })
  return `${formatDate(d, lang, 'shortWeekday').replace('.', '')} ${time}`
}

/** Time left until the window rolls over: "5d 3h", "2h 14m", "38m"; '' when unknown or past. */
export function remainingText(iso: string | null, now = Date.now()): string {
  const left = timeLeft(iso, now)
  return left ? translateLive(left.key, left.params) : ''
}

/** Always-visible one-line subscription meter at the bottom of the sidebar (Claude 5-hour and weekly windows). */
export function SubscriptionUsage() {
  const { t } = useT()
  const [plan, setPlan] = useState<ModelProviderOption | null>(null)
  // The countdown moves every minute even between two usage reads.
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 60_000)
    return () => clearInterval(t)
  }, [])
  useEffect(() => {
    let live = true
    const load = () =>
      void Promise.resolve()
        .then(() => window.nisso.adminModelOptions('default'))
        .then((o) => live && setPlan(pickPlan(o?.providers ?? [])))
        .catch(() => {
          /* keep the last reading; the server may be restarting */
        })
    load()
    const first = setTimeout(load, FIRST_RETRY_MS)
    const t = setInterval(load, POLL_MS)
    return () => {
      live = false
      clearTimeout(first)
      clearInterval(t)
    }
  }, [])
  if (!plan) return null
  const windows = sortWindows(plan.usage)
  const name = isClaude(plan) ? t('shell.usage.claude') : plan.name
  const label = (w: UsageWindow) => (WINDOW_LABEL_KEYS[w.label] ? t(WINDOW_LABEL_KEYS[w.label]) : w.label)
  const details = windows.map((w) => {
    const pct = Math.round(w.usedPercent)
    const reset = resetText(w.resetsAt)
    return reset ? t('shell.usage.titleReset', { label: label(w), pct, reset }) : t('shell.usage.title', { label: label(w), pct })
  })
  // The countdown is the one of the window closest to its limit.
  const tightest = windows.reduce((a, b) => (b.usedPercent > a.usedPercent ? b : a))
  return (
    <section className="usage" aria-label={t('shell.usage.region', { name })} title={details.join('\n')}>
      <ProviderLogo slug={plan.slug} name={plan.name} size={11} />
      <span className="usage-windows">
        {windows.map((w) => {
          const pct = Math.round(w.usedPercent)
          return (
            <span key={w.label} className={`usage-window usage-${usageLevel(pct)}`} role="meter" aria-label={t('shell.usage.meter', { label: label(w) })} aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}>
              {WINDOW_SHORT_KEYS[w.label] ? t(WINDOW_SHORT_KEYS[w.label]) : w.label} <span className="usage-pct">{pct}%</span>
            </span>
          )
        })}
      </span>
      <span className="usage-left">{remainingText(tightest.resetsAt, now)}</span>
    </section>
  )
}
