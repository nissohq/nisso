import type { TFunction } from 'i18next'
import type { Lang } from '../../shared/i18n'
import { clockHM, WEEKDAY_ON_KEYS, weekdayName } from './dateLabels'

/**
 * Minimal 5-field cron expression expansion (minute hour day-of-month month day-of-week), local time.
 * Supports `*`, lists, ranges, steps (`*\/15`, `7-22/2`), and 0/7 as Sunday. Day-of-month and day-of-week
 * follow cron's rule: when both are restricted, a day matches either. Returns null for anything it cannot parse.
 */

function field(src: string, min: number, max: number): Set<number> | null {
  const out = new Set<number>()
  for (const part of src.split(',')) {
    const m = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/.exec(part.trim())
    if (!m) return null
    const step = m[2] ? Number(m[2]) : 1
    if (step < 1) return null
    let lo: number
    let hi: number
    if (m[1] === '*') {
      lo = min
      hi = max
    } else {
      const [a, b] = m[1].split('-').map(Number)
      lo = a
      hi = b ?? (m[2] ? max : a)
    }
    if (lo < min || hi > max || lo > hi) return null
    for (let v = lo; v <= hi; v += step) out.add(v)
  }
  return out
}

export interface ParsedCron {
  minutes: number[]
  hours: number[]
  dom: Set<number>
  months: Set<number>
  dow: Set<number>
  domAny: boolean
  dowAny: boolean
}

export function parseCron(expr: string): ParsedCron | null {
  const parts = expr.trim().split(/\s+/)
  if (parts.length !== 5) return null
  const [mi, h, dom, mon, dow] = parts
  const minutes = field(mi, 0, 59)
  const hours = field(h, 0, 23)
  const doms = field(dom, 1, 31)
  const months = field(mon, 1, 12)
  const dows = field(dow, 0, 7)
  if (!minutes || !hours || !doms || !months || !dows) return null
  if (dows.has(7)) dows.add(0)
  return {
    minutes: [...minutes].sort((a, b) => a - b),
    hours: [...hours].sort((a, b) => a - b),
    dom: doms,
    months,
    dow: dows,
    domAny: dom.startsWith('*'),
    dowAny: dow.startsWith('*')
  }
}

function dayMatches(c: ParsedCron, d: Date): boolean {
  if (!c.months.has(d.getMonth() + 1)) return false
  const domOk = c.dom.has(d.getDate())
  const dowOk = c.dow.has(d.getDay())
  if (c.domAny && c.dowAny) return true
  if (c.domAny) return dowOk
  if (c.dowAny) return domOk
  return domOk || dowOk
}

/** Every fire time of `expr` on the local calendar day containing `day`, in order; null if unparseable. */
export function occurrencesOn(expr: string, day: Date): Date[] | null {
  const c = parseCron(expr)
  if (!c) return null
  const d = new Date(day.getFullYear(), day.getMonth(), day.getDate())
  if (!dayMatches(c, d)) return []
  const out: Date[] = []
  for (const h of c.hours) for (const m of c.minutes) out.push(new Date(d.getFullYear(), d.getMonth(), d.getDate(), h, m))
  return out
}

const pad = (n: string) => n.padStart(2, '0')

/** A short reading of common cron expressions in the UI language; the expression itself otherwise. */
export function describeCron(expr: string, t: TFunction, lang: Lang): string {
  const p = expr.trim().split(/\s+/)
  if (p.length !== 5) return expr
  const [mi, h, dom, mon, dow] = p
  const step = /^\*\/(\d+)$/
  if (step.test(mi) && h === '*' && dom === '*' && mon === '*' && dow === '*') return t('cron.sched.everyMinutes', { count: Number(step.exec(mi)![1]) })
  if (step.test(mi) && /^\d+-\d+$/.test(h) && dom === '*' && mon === '*' && dow === '*') return t('cron.desc.everyMinutesBetween', { count: Number(step.exec(mi)![1]), range: h.replace('-', '–') })
  if (/^\d+$/.test(mi) && h === '*' && dom === '*' && mon === '*' && dow === '*') return t('cron.desc.hourlyAt', { minute: pad(mi) })
  if (/^\d+$/.test(mi) && /^\d+(,\d+)*$/.test(h) && mon === '*') {
    if (Number(mi) > 59 || h.split(',').some((x) => Number(x) > 23)) return expr
    const times = h.split(',').map((x) => clockHM(Number(x), Number(mi), lang)).join(', ')
    if (dom === '*' && dow === '*') return t('cron.desc.daily', { times })
    if (dom === '*' && /^[0-7](,[0-7])*$/.test(dow)) return t('cron.sched.dayAt', { day: dow.split(',').map((d) => weekdayName(Number(d) % 7, lang)).join(', '), time: times })
    if (/^\d+$/.test(dom) && dow === '*') return t('cron.desc.monthly', { day: dom, times })
  }
  return expr
}

export type SchedulePick =
  | { kind: 'minutes'; every: number }
  | { kind: 'hourly'; minute: number }
  | { kind: 'daily'; time: string }
  | { kind: 'weekly'; days: number[]; time: string }
  | { kind: 'monthly'; day: number; time: string }
  | { kind: 'custom'; expr: string }

const hm = (time: string): [number, number] => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(time.trim())
  return m ? [Math.min(23, Number(m[1])), Math.min(59, Number(m[2]))] : [0, 0]
}

/** The cron expression for a picker state (weekday numbers: 0 = Sunday … 6 = Saturday). */
export function buildCron(p: SchedulePick): string {
  switch (p.kind) {
    case 'minutes':
      return `*/${Math.max(1, Math.floor(p.every))} * * * *`
    case 'hourly':
      return `${p.minute} * * * *`
    case 'daily': {
      const [h, m] = hm(p.time)
      return `${m} ${h} * * *`
    }
    case 'weekly': {
      const [h, m] = hm(p.time)
      const days = [...new Set(p.days)].sort((a, b) => ((a + 6) % 7) - ((b + 6) % 7))
      return `${m} ${h} * * ${days.join(',')}`
    }
    case 'monthly': {
      const [h, m] = hm(p.time)
      return `${m} ${h} ${p.day} * *`
    }
    case 'custom':
      return p.expr.trim()
  }
}

/** The inverse of buildCron for the simple shapes the picker produces; anything else is `custom`. */
export function parsePick(expr: string): SchedulePick {
  const e = expr.trim()
  const p = e.split(/\s+/)
  const t = (h: string, m: string) => `${String(Number(h)).padStart(2, '0')}:${String(Number(m)).padStart(2, '0')}`
  if (p.length === 5) {
    const [mi, h, dom, mon, dow] = p
    const num = /^\d+$/
    let r: RegExpExecArray | null
    if ((r = /^\*\/(\d+)$/.exec(mi)) && h === '*' && dom === '*' && mon === '*' && dow === '*') return { kind: 'minutes', every: Number(r[1]) }
    if (num.test(mi) && h === '*' && dom === '*' && mon === '*' && dow === '*') return { kind: 'hourly', minute: Number(mi) }
    if (num.test(mi) && num.test(h) && mon === '*') {
      if (dom === '*' && dow === '*') return { kind: 'daily', time: t(h, mi) }
      if (dom === '*' && /^[0-7](,[0-7])*$/.test(dow)) return { kind: 'weekly', days: dow.split(',').map((d) => Number(d) % 7), time: t(h, mi) }
      if (num.test(dom) && dow === '*') return { kind: 'monthly', day: Number(dom), time: t(h, mi) }
    }
  }
  return { kind: 'custom', expr: e }
}

/** The next `n` fire times strictly after `from` (looks up to ~2 years ahead). */
export function nextOccurrences(expr: string, from: Date, n: number): Date[] {
  const out: Date[] = []
  const start = new Date(from.getFullYear(), from.getMonth(), from.getDate())
  for (let i = 0; i < 800 && out.length < n; i++) {
    const day = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i)
    const slots = occurrencesOn(expr, day)
    if (!slots) return []
    for (const d of slots) {
      if (d.getTime() > from.getTime() && out.length < n) out.push(d)
    }
  }
  return out
}

const clock = (time: string, lang: Lang): string => {
  const [h, m] = hm(time)
  return clockHM(h, m, lang)
}

/** "Every Monday at 9:00" / "Every Monday at 9:00 AM" */
export function describePick(p: SchedulePick, t: TFunction, lang: Lang): string {
  switch (p.kind) {
    case 'minutes':
      return t('cron.sched.everyMinutes', { count: p.every })
    case 'hourly':
      return t('cron.sched.hourlyAt', { minute: String(p.minute).padStart(2, '0') })
    case 'daily':
      return t('cron.sched.daily', { time: clock(p.time, lang) })
    case 'weekly': {
      if (p.days.length === 0) return t('cron.sched.pickDay')
      const days = [...new Set(p.days)].sort((a, b) => ((a + 6) % 7) - ((b + 6) % 7)).map((d) => t(WEEKDAY_ON_KEYS[d]))
      const list = days.length > 1 ? t('cron.sched.and', { list: days.slice(0, -1).join(', '), last: days[days.length - 1] }) : days[0]
      return t('cron.sched.weeklyEvery', { days: list, time: clock(p.time, lang) })
    }
    case 'monthly':
      return t('cron.sched.monthly', { day: p.day, time: clock(p.time, lang) })
    case 'custom':
      return p.expr.trim() ? describeCron(p.expr, t, lang) : t('cron.sched.enterExpr')
  }
}
