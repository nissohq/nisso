import { render, screen } from '@testing-library/react'
import type { CronJob } from '../../shared/cron'
import { createI18n } from '../../shared/i18n'
import { I18nProvider } from '../i18n/I18nProvider'
import { rangeLabel } from './cronCal'
import { describeCron, describePick } from './cronExpr'
import { scheduleText, statusLine } from './cronText'

// The suite runs in Hungarian; this file renders the cron area under English.
afterAll(() => {
  createI18n('hu')
})

const en = createI18n('en', { react: false })
const t = en.t.bind(en)
const job = (over: Partial<CronJob> = {}, expr = '0 9 * * *'): CronJob => ({
  id: 'a', name: 'job-a', prompt: 'p', schedule: { kind: 'cron', expr, display: expr }, schedule_display: expr,
  enabled: true, state: 'scheduled', next_run_at: null, last_run_at: null, last_error: null, latest_execution: null,
  profile: 'ember', profile_name: 'ember', is_default_profile: false, ...over
})

test('schedule helpers read in English', () => {
  const now = new Date(2026, 11, 9, 12, 0).getTime()
  expect(scheduleText(job({}, '30 7 * * 1-5'), t, 'en')).toBe('Weekdays at 7:30 AM')
  expect(scheduleText(job({}, '0 13 * * 1,3,5'), t, 'en')).toBe('Monday, Wednesday, Friday at 1:00 PM')
  expect(scheduleText(job({}, '0 8 * * 1'), t, 'en')).toBe('Mondays at 8:00 AM')
  expect(scheduleText(job({}, '*/30 * * * *'), t, 'en')).toBe('Every 30 minutes')
  expect(describeCron('0 9 * * 1', t, 'en')).toBe('Monday at 9:00 AM')
  expect(describePick({ kind: 'weekly', days: [1, 3], time: '09:00' }, t, 'en')).toBe('Every Monday and Wednesday at 9:00 AM')
  expect(statusLine(job({ enabled: false }), now, t, 'en')).toBe('Paused · has not run yet')
  expect(rangeLabel(new Date(2026, 11, 7).getTime(), 7, t, 'en')).toBe('December 7–13')
  expect(rangeLabel(new Date(2026, 10, 30).getTime(), 7, t, 'en')).toBe('Nov 30 – Dec 6')
})
