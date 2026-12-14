import { fireEvent, render, screen } from '@testing-library/react'
import type { CronJob } from '../../shared/cron'
import { CronCalendar } from './CronCalendar'
import { topOf } from './cronCal'
import type { RunItem } from './runsData'

const mk = (id: string, profile: string, expr: string, over: Partial<CronJob> = {}): CronJob => ({
  id, name: `job-${id}`, prompt: '', schedule: { kind: 'cron', expr, display: expr }, schedule_display: expr,
  enabled: true, state: 'scheduled', next_run_at: null, last_run_at: null, last_error: null, latest_execution: null,
  profile, profile_name: profile, is_default_profile: false, ...over
})
const D = (y: number, m: number, d: number, h = 0, mi = 0) => new Date(y, m - 1, d, h, mi).getTime()
const run = (jobId: string, profile: string, at: number, status: RunItem['status'] = 'ok'): RunItem => ({ id: `r${jobId}${at}`, jobId, jobName: jobId, profile, at, end: null, status, preview: '', error: null, sessionId: null, raw: {} as RunItem['raw'] })

const NOW = D(2026, 12, 9, 12, 0) // Wednesday
const jobs = [mk('a', 'ember', '0 9 * * *'), mk('p', 'basil', '0 11 * * *', { enabled: false })]
const runs = [run('a', 'ember', D(2026, 12, 8, 9), 'bad'), run('a', 'ember', D(2026, 12, 9, 9)), run('p', 'basil', D(2026, 12, 8, 11))]
const col = (container: HTMLElement, y: number, m: number, d: number) => container.querySelector(`[data-day="${D(y, m, d)}"]`) as HTMLElement

function setup(onSelect = vi.fn()) {
  const r = render(<CronCalendar jobs={jobs} runs={runs} now={NOW} selectedKey={null} onSelect={onSelect} />)
  return { ...r, onSelect }
}

test('week from Monday: title, seven columns, today marked, legend and mini month', () => {
  const { container } = setup()
  expect(screen.getByText('December 7–13')).toBeInTheDocument()
  expect(container.querySelectorAll('.cc-col')).toHaveLength(7)
  expect(col(container, 2026, 12, 7)).not.toBeNull()
  expect(col(container, 2026, 12, 13)).not.toBeNull()
  expect(col(container, 2026, 12, 9).classList.contains('today')).toBe(true)
  expect(screen.getByText('December 2026')).toBeInTheDocument()
  expect(screen.getByText('Bots')).toBeInTheDocument()
  expect(container.querySelector('.cc-md.today')?.textContent).toBe('9')
})

test('past blocks come from the runs, future ones from the schedule; paused future is hidden', () => {
  const { container } = setup()
  const tue = col(container, 2026, 12, 8)
  const failed = tue.querySelector('.cs-blk.failed') as HTMLElement
  expect(failed.style.top).toBe(`${9 * 56 + 1}px`)
  expect(failed).toHaveAttribute('aria-label', '9:00 AM job-a, failed')
  expect(tue.querySelectorAll('.cs-blk')).toHaveLength(2) // job-a failed run + paused job's past run
  const thu = col(container, 2026, 12, 10)
  expect(thu.querySelectorAll('.cs-blk')).toHaveLength(1) // only job-a; paused job-p is not forecast
  expect(thu.querySelector('.cs-blk')?.classList.contains('past')).toBe(false)
  const wed = col(container, 2026, 12, 9)
  expect(wed.querySelectorAll('.cs-blk')).toHaveLength(1) // 9:00 happened, nothing else today
  expect(wed.querySelector('.cs-blk')?.classList.contains('past')).toBe(true)
})

test('the now line sits in today\'s column only', () => {
  const { container } = setup()
  const lines = container.querySelectorAll('[data-testid="now-line"]')
  expect(lines).toHaveLength(1)
  expect(col(container, 2026, 12, 9).contains(lines[0])).toBe(true)
  expect((lines[0] as HTMLElement).style.top).toBe(`${topOf(NOW)}px`)
})

test('opens scrolled to 7:00', () => {
  const spy = vi.spyOn(Element.prototype, 'scrollTo')
  setup()
  expect(spy).toHaveBeenCalledWith({ top: 7 * 56 })
  spy.mockRestore()
})

test('clicking a block hands the job over', () => {
  const { onSelect } = setup()
  fireEvent.click(screen.getAllByRole('button', { name: '9:00 AM job-a' })[0])
  expect(onSelect).toHaveBeenCalledWith(jobs[0])
})

test('Today, previous/next week, Day/Week', () => {
  const { container } = setup()
  fireEvent.click(screen.getByRole('button', { name: 'Next week' }))
  expect(screen.getByText('December 14–20')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Previous week' }))
  fireEvent.click(screen.getByRole('button', { name: 'Previous week' }))
  expect(screen.getByText('Nov 30 – Dec 6')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Today' }))
  expect(screen.getByText('December 7–13')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Day' }))
  expect(container.querySelectorAll('.cc-col')).toHaveLength(1)
  expect(screen.getByText('Wednesday, December 9')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Next day' }))
  expect(screen.getByText('Thursday, December 10')).toBeInTheDocument()
})

test('picking a day in the mini month jumps there', () => {
  setup()
  fireEvent.click(screen.getByRole('button', { name: 'December 24' }))
  expect(screen.getByText('December 21–27')).toBeInTheDocument()
})
