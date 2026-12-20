import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { CronJob, CronRun } from '../../shared/cron'
import type { NissoApi } from '../../shared/ipc'
import { PaneHostProvider } from '../shell/PaneHost'
import { Cron } from '../pages/Cron'
import { takeCronJob, writeCronJob } from './cronUtil'
import { clearRunsCache } from './runsData'

vi.mock('../chat/ChatView', () => ({ ChatView: (p: { storedId: string | null }) => <div data-testid="chatview">{p.storedId}</div> }))

const mk = (id: string, profile: string, expr: string, over: Partial<CronJob> = {}): CronJob => ({
  id, name: `job-${id}`, prompt: 'p', schedule: { kind: 'cron', expr, display: expr }, schedule_display: expr,
  enabled: true, state: 'scheduled', next_run_at: null, last_run_at: null, last_error: null, latest_execution: null,
  profile, profile_name: profile, is_default_profile: false, ...over
})
const jobs: CronJob[] = [
  mk('ok', 'ember', '0 9 * * *'),
  mk('bad', 'ember', '30 7 * * 1-5', { last_error: 'Meta API timeout\nsecond line' }),
  mk('off', 'ember', '0 11 * * *', { enabled: false }),
  mk('w', 'abby', '0 8 * * 1')
]

function setup(over: Record<string, unknown> = {}, rs: CronRun[] = []) {
  clearRunsCache()
  const api = {
    cronJobs: vi.fn(async () => jobs), cronRuns: vi.fn(async () => rs), cronPause: vi.fn(async () => {}), cronResume: vi.fn(async () => {}),
    cronTrigger: vi.fn(async () => {}), cronDelete: vi.fn(async () => {}), adminProfiles: vi.fn(async () => []), ...over
  }
  window.nisso = api as unknown as NissoApi
  render(<PaneHostProvider value={{ openItem: vi.fn(), openTask: vi.fn(), open: vi.fn(), close: vi.fn(), selectedKey: null }}><Cron /></PaneHostProvider>)
  return api
}

test('cards per bot (alphabetical), failed first, then on, then paused', async () => {
  setup()
  await screen.findByText('job-ok')
  const groups = screen.getAllByRole('region')
  expect(groups.map((g) => g.getAttribute('aria-label'))).toEqual(['abby', 'ember'])
  expect(within(groups[1]).getByText('3 jobs')).toBeInTheDocument()
  const names = [...groups[1].querySelectorAll('.cs-name')].map((n) => n.textContent)
  expect(names).toEqual(['job-bad', 'job-ok', 'job-off'])
  expect(within(groups[1]).getByText('The last run failed: Meta API timeout')).toBeInTheDocument()
  expect(screen.getByText('Weekdays at 7:30 AM')).toBeInTheDocument()
  expect(screen.getByText('Mondays at 8:00 AM')).toBeInTheDocument()
  expect(screen.getByRole('heading', { name: 'Scheduled jobs' })).toBeInTheDocument()
})

test('the switch pauses an enabled job and resumes a paused one', async () => {
  const api = setup()
  fireEvent.click(await screen.findByRole('switch', { name: 'job-ok enabled' }))
  await waitFor(() => expect(api.cronPause).toHaveBeenCalledWith('ok', 'ember'))
  fireEvent.click(screen.getByRole('switch', { name: 'job-off enabled' }))
  await waitFor(() => expect(api.cronResume).toHaveBeenCalledWith('off', 'ember'))
})

const openMore = () => fireEvent.click(screen.getByRole('button', { name: 'More' }))

test('the bot pill filters the list; Pause all (in the ⋯ menu) asks first, then pauses the enabled ones', async () => {
  const api = setup()
  await screen.findByText('job-ok')
  fireEvent.click(screen.getByRole('button', { name: /All bots/ }))
  fireEvent.click(screen.getByRole('option', { name: /ember/ }))
  expect(screen.queryByText('job-w')).toBeNull()
  expect(screen.getByRole('button', { name: /ember/ })).toBeInTheDocument()
  openMore()
  fireEvent.click(screen.getByRole('menuitem', { name: 'Pause all' }))
  expect(api.cronPause).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Yes' }))
  await waitFor(() => expect(api.cronPause).toHaveBeenCalledTimes(2))
})

test('a row opens the detail panel whose buttons call the matching IPC; delete asks first; Esc closes', async () => {
  const api = setup()
  fireEvent.click(await screen.findByRole('button', { name: /job-ok/ }))
  const panel = await screen.findByRole('region', { name: 'Job details' })
  expect(within(panel).getByText('Next run')).toBeInTheDocument()
  fireEvent.click(within(panel).getByRole('button', { name: 'Run now' }))
  await waitFor(() => expect(api.cronTrigger).toHaveBeenCalledWith('ok', 'ember'))
  fireEvent.click(within(panel).getByRole('button', { name: 'Pause' }))
  await waitFor(() => expect(api.cronPause).toHaveBeenCalledWith('ok', 'ember'))
  fireEvent.click(within(panel).getByRole('button', { name: 'Delete' }))
  expect(api.cronDelete).not.toHaveBeenCalled()
  fireEvent.click(within(panel).getByRole('button', { name: 'Yes' }))
  await waitFor(() => expect(api.cronDelete).toHaveBeenCalledWith('ok', 'ember'))
  await waitFor(() => expect(screen.queryByRole('region', { name: 'Job details' })).toBeNull())
})

test('the job opens in a side panel next to the list; the header stays full width; Close closes it', async () => {
  setup()
  fireEvent.click(await screen.findByRole('button', { name: /job-ok/ }))
  const detail = await screen.findByRole('region', { name: 'Job details' })
  expect(screen.getByText('job-off')).toBeInTheDocument()
  expect(screen.getByRole('heading', { name: 'Scheduled jobs' }).closest('.cs-headcol')).not.toBeNull()
  fireEvent.click(within(detail).getByRole('button', { name: 'Close' }))
  expect(screen.queryByRole('region', { name: 'Job details' })).toBeNull()
})

test('Edit opens the dialog; the paused job offers Resume', async () => {
  const api = setup()
  fireEvent.click(await screen.findByRole('button', { name: /job-off/ }))
  const panel = await screen.findByRole('region', { name: 'Job details' })
  fireEvent.click(within(panel).getByRole('button', { name: 'Resume' }))
  await waitFor(() => expect(api.cronResume).toHaveBeenCalledWith('off', 'ember'))
  fireEvent.click(within(panel).getByRole('button', { name: 'Edit' }))
  expect(await screen.findByRole('dialog')).toBeInTheDocument()
})

test('Esc closes the panel; + New opens the create dialog', async () => {
  setup()
  fireEvent.click(await screen.findByRole('button', { name: /job-ok/ }))
  await screen.findByRole('region', { name: 'Job details' })
  fireEvent.keyDown(document, { key: 'Escape' })
  expect(screen.queryByRole('region', { name: 'Job details' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: /New/ }))
  expect(await screen.findByRole('dialog')).toBeInTheDocument()
})

test('a finished run in the panel shows its result; clicking it opens the run view', async () => {
  const started = Date.now() / 1000 - 3600
  const rs: CronRun[] = [{ id: 's1', source: 'cron', title: 'Run', preview: 'done', started_at: started, ended_at: started + 120, is_active: false }]
  setup({}, rs)
  fireEvent.click(await screen.findByRole('button', { name: /job-ok/ }))
  const run = await screen.findByRole('button', { name: /OK, 2 min/ })
  fireEvent.click(run)
  // the run opens in place (its detail), with a back link to the Runs list
  expect(await screen.findByTestId('chatview')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: /‹ Runs/ }))
  expect(await screen.findByLabelText('List of runs')).toBeInTheDocument()
})

test('the List | Calendar choice is remembered', async () => {
  setup()
  await screen.findByText('job-ok')
  fireEvent.click(screen.getByRole('button', { name: 'Calendar' }))
  expect(localStorage.getItem('nisso.cron.view')).toBe('calendar')
  expect(screen.getByRole('button', { name: 'Calendar' })).toHaveAttribute('aria-pressed', 'true')
})

test('Calendar shows blocks; clicking one opens the detail panel', async () => {
  // A Wednesday morning: the week view starts on Monday, so on a Sunday after 9:00 no 9:00 block would be left.
  vi.useFakeTimers({ toFake: ['Date'], shouldAdvanceTime: true })
  vi.setSystemTime(new Date(2026, 11, 16, 8, 0))
  onTestFinished(() => { vi.useRealTimers() })
  setup()
  await screen.findByText('job-ok')
  fireEvent.click(screen.getByRole('button', { name: 'Calendar' }))
  openMore()
  expect(screen.queryByRole('menuitem', { name: 'Pause all' })).toBeNull()
  fireEvent.keyDown(document, { key: 'Escape' })
  const block = (await screen.findAllByRole('button', { name: /^9:00 AM job-ok/ }))[0]
  fireEvent.click(block)
  expect(await screen.findByRole('region', { name: 'Job details' })).toBeInTheDocument()
})

test('Home failed-jobs filter shows a removable Failed chip (one-shot); the ⋯ menu toggles it', async () => {
  localStorage.setItem('nisso.cron.filter', 'bad')
  setup()
  await screen.findByText('job-bad')
  expect(screen.queryByText('job-ok')).toBeNull()
  expect(localStorage.getItem('nisso.cron.filter')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Remove the Failed filter' }))
  expect(await screen.findByText('job-ok')).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Remove the Failed filter' })).toBeNull()
  openMore()
  fireEvent.click(screen.getByRole('menuitem', { name: 'Failed only' }))
  expect(screen.queryByText('job-ok')).toBeNull()
  expect(screen.getByRole('button', { name: 'Remove the Failed filter' })).toBeInTheDocument()
})

test('Runs is part of the List | Calendar | Runs control and opens the all-runs view under the same header', async () => {
  setup()
  await screen.findByText('job-ok')
  fireEvent.click(screen.getByRole('button', { name: 'Runs' }))
  expect(await screen.findByLabelText('List of runs')).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Runs' })).toHaveAttribute('aria-pressed', 'true')
  expect(screen.getByRole('heading', { name: 'Scheduled jobs' })).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'List' }))
  expect(await screen.findByText('job-ok')).toBeInTheDocument()
})

test('opens on the job that was asked for, once', async () => {
  writeCronJob({ profile: 'abby', id: 'w' })
  setup()
  expect(await screen.findByRole('button', { name: 'Close' })).toBeInTheDocument()
  expect(takeCronJob()).toBeNull()
})

test('two machines: each row and the panel say which machine runs the job; Move to the VPS calls cronMove, then the list is read again', async () => {
  const two = [mk('ok', 'ember', '0 9 * * *', { runs_on: 'mac' }), mk('w', 'abby', '0 8 * * 1', { runs_on: 'vps' })]
  let moved = false
  const api = setup({
    cronJobs: vi.fn(async () => (moved ? [{ ...two[0], runs_on: 'vps', moving: true }, two[1]] : two)),
    cronMove: vi.fn(async () => void (moved = true))
  })
  await screen.findByText('job-ok')
  expect(screen.getByText('runs on the Mac')).toBeInTheDocument()
  expect(screen.getByText('runs on the VPS')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: /job-ok/ }))
  const panel = await screen.findByRole('region', { name: 'Job details' })
  expect(within(panel).getByText(/runs on the Mac/)).toBeInTheDocument()
  expect(within(panel).queryByRole('button', { name: 'Move to the Mac' })).toBeNull()
  const calls = api.cronJobs.mock.calls.length
  fireEvent.click(within(panel).getByRole('button', { name: 'Move to the VPS' }))
  await waitFor(() => expect((api as unknown as { cronMove: ReturnType<typeof vi.fn> }).cronMove).toHaveBeenCalledWith('ok', 'vps', 'ember'))
  // Not trusted from here: the list is read again, and it says the job is on its way.
  await waitFor(() => expect(api.cronJobs.mock.calls.length).toBeGreaterThan(calls))
  expect(await within(panel).findByText(/moving to the VPS…/)).toBeInTheDocument()
  expect(within(panel).queryByRole('button', { name: /Move to/ })).toBeNull()
})

test('one machine: no machine label and no Move button', async () => {
  setup({ cronMove: vi.fn() })
  fireEvent.click(await screen.findByRole('button', { name: /job-ok/ }))
  const panel = await screen.findByRole('region', { name: 'Job details' })
  expect(screen.queryByText(/runs on the|moving to the/)).toBeNull()
  expect(within(panel).queryByRole('button', { name: /Move to/ })).toBeNull()
})

test('a refused move says why', async () => {
  const { LocalizedError } = await import('../../shared/i18n/errors')
  setup({
    cronJobs: vi.fn(async () => [mk('ok', 'ember', '0 9 * * *', { runs_on: 'vps' })]),
    cronMove: vi.fn(async () => {
      throw new LocalizedError('cron.move.cannotHold')
    })
  })
  fireEvent.click(await screen.findByRole('button', { name: /job-ok/ }))
  const panel = await screen.findByRole('region', { name: 'Job details' })
  fireEvent.click(within(panel).getByRole('button', { name: 'Move to the Mac' }))
  expect(await within(panel).findByRole('alert')).toHaveTextContent(/Could not move the job.*cannot run on this machine/)
})

test('Move cannot be clicked twice: the button is off while the move is on its way', async () => {
  let done: () => void = () => undefined
  const api = setup({
    cronJobs: vi.fn(async () => [mk('ok', 'ember', '0 9 * * *', { runs_on: 'mac' })]),
    cronMove: vi.fn(() => new Promise<void>((r) => (done = r)))
  })
  fireEvent.click(await screen.findByRole('button', { name: /job-ok/ }))
  const panel = await screen.findByRole('region', { name: 'Job details' })
  const btn = within(panel).getByRole('button', { name: 'Move to the VPS' })
  fireEvent.click(btn)
  fireEvent.click(btn)
  expect((api as unknown as { cronMove: ReturnType<typeof vi.fn> }).cronMove).toHaveBeenCalledTimes(1)
  expect(btn).toBeDisabled()
  done()
  await waitFor(() => expect(btn).not.toBeDisabled())
})
