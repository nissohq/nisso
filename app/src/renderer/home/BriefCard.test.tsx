import { act, render, renderHook, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { CronJob, CronRun } from '../../shared/cron'
import type { InboxItem } from '../../shared/inbox'
import type { NissoApi, PresenceInfo } from '../../shared/ipc'
import type { RunItem } from '../cron/runsData'
import { NavProvider } from '../shell/Nav'
import { clearRunsCache } from '../cron/runsData'
import { BriefCard } from './BriefCard'
import { routinesToday } from './brief'
import { useBriefData, type BriefData } from './useBriefData'

const NOW = new Date(2026, 11, 8, 10, 0).getTime()
const NOW_S = Math.floor(NOW / 1000)
const todoItem = (n: number, extra: Partial<InboxItem> = {}): InboxItem =>
  ({ key: `kanban:main:t${n}`, kind: 'approval', title: `Item ${n}`, who: 'alfa', taskId: `t${n}`, at: NOW_S - 100 + n, ...extra }) as InboxItem
const run = (id: string, status: RunItem['status'], at = NOW - 3600_000): RunItem =>
  ({ id, jobId: 'a', jobName: 'job-a', profile: 'default', at, end: null, status, preview: '', error: status === 'bad' ? 'Timeout' : null, sessionId: null, raw: {} as CronRun })
const jobOf = (id: string, extra: Partial<CronJob> = {}): CronJob => ({
  id, name: `job-${id}`, prompt: '', schedule: { kind: 'cron', expr: '0 23 * * *', display: '' }, schedule_display: '',
  enabled: true, state: 'scheduled', next_run_at: null, last_run_at: null, last_error: null, latest_execution: null,
  profile: 'default', profile_name: 'default', is_default_profile: true, ...extra
}) as CronJob
const base = (extra: Partial<BriefData> = {}): BriefData => ({
  bots: [], botsDown: false, jobs: [jobOf('a', { last_error: 'Timeout' })], jobsDown: false,
  runs: Array.from({ length: 12 }, (_, i) => run(`ok${i}`, 'ok')), runsDown: false,
  nowMs: NOW, ...extra
})

let navigate = vi.fn()
let presenceCb: ((p: PresenceInfo) => void) | null = null
function setup(presence: PresenceInfo | null, extra: Record<string, unknown> = {}) {
  window.nisso = {
    presence: vi.fn(async () => presence),
    onPresence: vi.fn((cb: (p: PresenceInfo) => void) => { presenceCb = cb; return () => {} }),
    bots: vi.fn(async () => []), botProfiles: vi.fn(async () => []),
    ...extra
  } as unknown as NissoApi
}
function ui(items: InboxItem[], data: BriefData, variant?: 'desktop' | 'mobile', onOpenItem?: (k: string) => void) {
  const nav = { route: 'home' as const, navigate, openSession() {}, openBot() {}, openFile() {}, consumeReveal() {} }
  return <NavProvider value={nav}><BriefCard items={items} data={data} variant={variant} onOpenItem={onOpenItem} /></NavProvider>
}

beforeEach(() => {
  navigate = vi.fn()
  presenceCb = null
  localStorage.clear()
  vi.useFakeTimers({ toFake: ['Date'], now: NOW })
})
afterEach(() => vi.useRealTimers())

const three = [1, 2, 3].map((n) => todoItem(n))

test('shows Nisso as the sender, the title and long date', async () => {
  setup({ at: 1, returned: false, since: null })
  render(ui(three, base()))
  expect(screen.getByText('Nisso')).toBeInTheDocument()
  expect(screen.getByRole('heading', { name: "Today's summary" })).toBeInTheDocument()
  expect(screen.getByText('Tuesday, December 8')).toBeInTheDocument()
})

test('collapsed line when not returned', async () => {
  setup({ at: 1, returned: false, since: null })
  render(ui(three, base()))
  expect(await screen.findByText('3 waiting for you · 1 routine failed')).toBeInTheDocument()
  expect(screen.queryByText('Needs you (3)')).toBeNull()
})

test('a rejecting presence() leaves the card collapsed', async () => {
  setup(null, { presence: vi.fn(async () => { throw new Error('no handler') }) })
  render(ui(three, base()))
  expect(await screen.findByText(/3 waiting for you/)).toBeInTheDocument()
})

test('opens with What happened after a return', async () => {
  setup({ at: 5, returned: true, since: NOW_S - 4 * 3600 })
  render(ui(three, base()))
  expect(await screen.findByRole('heading', { name: /Needs you/ })).toHaveTextContent('Needs you (3)')
  expect(screen.getByText(/^While you were away: 3 new to-do/)).toBeInTheDocument()
})

test('showing a return acknowledges it to main', async () => {
  setup({ at: 5, returned: true, since: null }, { presenceAck: vi.fn(async () => {}) })
  render(ui(three, base()))
  await screen.findByRole('heading', { name: /Needs you/ })
  expect(window.nisso.presenceAck).toHaveBeenCalledWith(5)
})

test('a manual collapse sticks until the next return', async () => {
  setup({ at: 5, returned: true, since: NOW_S - 4 * 3600 })
  const v = render(ui(three, base()))
  await screen.findByRole('heading', { name: /Needs you/ })
  await userEvent.click(screen.getByRole('button', { name: 'Collapse summary' }))
  expect(localStorage.getItem('nisso.brief.collapsedAt')).toBe('5')
  v.unmount()
  render(ui(three, base()))
  expect(await screen.findByText(/3 waiting for you/)).toBeInTheDocument()
  expect(screen.queryByRole('heading', { name: /Needs you/ })).toBeNull()
  act(() => presenceCb?.({ at: 9, returned: true, since: NOW_S - 3600 }))
  expect(await screen.findByRole('heading', { name: /Needs you/ })).toBeInTheDocument()
})

test('shows four to-dos then +N more', async () => {
  setup({ at: 5, returned: true, since: null })
  const items = Array.from({ length: 8 }, (_, i) => todoItem(i + 1))
  render(ui(items, base()))
  await screen.findByRole('heading', { name: /Needs you/ })
  expect(screen.getAllByRole('listitem').filter((li) => li.className.includes('ir') && li.textContent?.includes('Item'))).toHaveLength(4)
  await userEvent.click(screen.getByText('+4 more'))
  expect(navigate).toHaveBeenCalledWith('inbox')
})

test('answering moves the next item up', async () => {
  setup({ at: 5, returned: true, since: null })
  const items = Array.from({ length: 8 }, (_, i) => todoItem(i + 1))
  const v = render(ui(items, base()))
  await screen.findByText('+4 more')
  const closed = items.map((i, n) => (n === 0 ? { ...i, closed: { at: NOW_S, reason: 'answered' as const } } : i))
  v.rerender(ui(closed, base()))
  expect(screen.getByText('+3 more')).toBeInTheDocument()
  expect(screen.queryByText(/Item 1/)).toBeNull()
  expect(screen.getByText(/Item 5/)).toBeInTheDocument()
})

test('todo rows carry the reason verb and open the item on click', async () => {
  setup({ at: 5, returned: true, since: null })
  const onOpen = vi.fn()
  render(ui(three, base(), 'desktop', onOpen))
  expect(await screen.findAllByText('Waiting for your approval')).toHaveLength(3)
  await userEvent.click(screen.getByText(/Item 2/))
  expect(onOpen).toHaveBeenCalledWith('kanban:main:t2')
})

test('the footer counts to-dos and info, and inbox open navigates', async () => {
  setup({ at: 5, returned: true, since: null })
  const info = { key: 'kanban:main:i1', kind: 'done', title: 'Finished thing', who: 'alfa', taskId: 'i1', at: NOW_S - 50 } as InboxItem
  render(ui([...three, info], base()))
  expect(await screen.findByText('3 waiting for you · 1 updates')).toBeInTheDocument()
  await userEvent.click(screen.getByRole('button', { name: 'Open Needs you' }))
  expect(navigate).toHaveBeenCalledWith('inbox')
})

test('empty inbox says Nothing is waiting for you.', async () => {
  setup({ at: 5, returned: true, since: null })
  render(ui([], base()))
  expect(await screen.findByText('Nothing needs you right now.')).toBeInTheDocument()
})

test('cron unavailable shows Unavailable. and the collapsed line drops routines', async () => {
  setup({ at: 1, returned: false, since: null })
  const d = base({ jobs: null, jobsDown: true, runs: null })
  const v = render(ui(three, d))
  expect(await screen.findByText('3 waiting for you')).toBeInTheDocument()
  await userEvent.click(screen.getByRole('button', { name: 'Expand summary' }))
  const sec = screen.getByRole('heading', { name: /Today's routines/ }).closest('section')!
  expect(within(sec).getByText('Unavailable.')).toBeInTheDocument()
  v.unmount()
})

test('failed routines link to the filtered Cron page', async () => {
  setup({ at: 5, returned: true, since: null })
  render(ui([], base()))
  await userEvent.click(await screen.findByRole('button', { name: /job-a/ }))
  expect(localStorage.getItem('nisso.cron.filter')).toBe('bad')
  expect(navigate).toHaveBeenCalledWith('cron')
})

test('a job that failed yesterday and has not run since still shows (and counts) in the card', async () => {
  setup({ at: 5, returned: true, since: null })
  const yesterday = run('old', 'bad', NOW - 20 * 3600_000)
  render(ui([], base({ runs: [yesterday] })))
  expect(await screen.findByRole('heading', { name: /Today's routines · 1 failed/ })).toBeInTheDocument()
  expect(screen.getByText('Timeout')).toBeInTheDocument()
})

test('at most six failing jobs, then and N more', async () => {
  setup({ at: 5, returned: true, since: null })
  const jobs = Array.from({ length: 8 }, (_, i) => jobOf(String(i), { last_error: 'x' }))
  render(ui([], base({ jobs, runs: [] })))
  await screen.findByRole('heading', { name: /Today's routines/ })
  const sec = screen.getByRole('heading', { name: /Today's routines/ }).closest('section')!
  expect(within(sec).getAllByRole('listitem')).toHaveLength(6)
  await userEvent.click(within(sec).getByText('and 2 more'))
  expect(navigate).toHaveBeenCalledWith('cron')
})

test('every runs fetch failing shows Unavailable., not 0 ok', async () => {
  setup({ at: 5, returned: true, since: null })
  render(ui(three, base({ runs: null, runsDown: true })))
  const sec = (await screen.findByRole('heading', { name: /^Today's routines/ })).closest('section')!
  expect(within(sec).getByText('Unavailable.')).toBeInTheDocument()
  expect(screen.queryByText(/ ok/)).toBeNull()
})

test('bots unavailable shows Unavailable. in Bots', async () => {
  setup({ at: 5, returned: true, since: null })
  render(ui([], base({ bots: null, botsDown: true })))
  const sec = (await screen.findByRole('heading', { name: /^Bots/ })).closest('section')!
  expect(within(sec).getByText('Unavailable.')).toBeInTheDocument()
})

test('mobile variant starts collapsed and ignores presence', async () => {
  setup({ at: 5, returned: true, since: null })
  render(ui(three, base(), 'mobile'))
  expect(screen.getByText(/3 waiting for you/)).toBeInTheDocument()
  expect(window.nisso.presence).not.toHaveBeenCalled()
  expect(screen.queryByRole('heading', { name: /Needs you/ })).toBeNull()
})

describe('useBriefData', () => {
  const cronRun = (id: string, hh: number, d: number) =>
    ({ id, title: 'ok', started_at: new Date(2026, 11, d, hh).getTime() / 1000, ended_at: new Date(2026, 11, d, hh, 1).getTime() / 1000, source: 'cron' }) as unknown as CronRun
  beforeEach(() => {
    vi.useRealTimers()
    vi.useFakeTimers({ now: new Date(2026, 11, 8, 23, 59, 30).getTime() })
    clearRunsCache()
  })
  function api(cronRuns: unknown) {
    window.nisso = {
      bots: vi.fn(async () => []), botProfiles: vi.fn(async () => []),
      cronJobs: vi.fn(async () => [jobOf('a')]), cronRuns
    } as unknown as NissoApi
  }
  test('rolls over at midnight and reloads runs on its tick', async () => {
    let runs = [cronRun('r1', 23, 8)]
    api(vi.fn(async () => runs))
    const { result } = renderHook(() => useBriefData())
    await act(async () => { await vi.advanceTimersByTimeAsync(10) })
    expect(new Date(result.current.nowMs).getDate()).toBe(8)
    expect(routinesToday(result.current.jobs!, result.current.runs!, result.current.nowMs).ok).toBe(1)
    runs = [cronRun('r2', 0, 9), cronRun('r1', 23, 8)]
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
    expect(new Date(result.current.nowMs).getDate()).toBe(9)
    // r1 no longer counts today; the run that finished after the first load does.
    expect(routinesToday(result.current.jobs!, result.current.runs!, result.current.nowMs).ok).toBe(1)
    setup({ at: 1, returned: false, since: null })
    render(ui([], result.current))
    expect(screen.getByText('Wednesday, December 9')).toBeInTheDocument()
  })
  test('every cronRuns call failing marks the runs down', async () => {
    api(vi.fn(async () => { throw new Error('x') }))
    const { result } = renderHook(() => useBriefData())
    await act(async () => { await vi.advanceTimersByTimeAsync(10) })
    expect(result.current.runsDown).toBe(true)
    expect(result.current.runs).toBeNull()
  })
})
