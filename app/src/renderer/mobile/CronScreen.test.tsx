import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useEffect, useState } from 'react'
import type { CronJob, CronRun } from '../../shared/cron'
import type { NissoApi } from '../../shared/ipc'
import { writeCronJob } from '../cron/cronUtil'
import { clearRunsCache } from '../cron/runsData'
import { PaneHostProvider } from '../shell/PaneHost'
import { CronScreen } from './CronScreen'
import { parseHash, type MobileRoute } from './routes'

vi.mock('../chat/ChatView', () => ({ ChatView: () => <div data-testid="chatview" /> }))

const job = (id: string, extra: Partial<CronJob> = {}): CronJob => ({
  id, name: `job-${id}`, prompt: 'p', schedule: { kind: 'cron', expr: '0 9 * * *', display: '0 9 * * *' }, schedule_display: '0 9 * * *',
  enabled: true, state: 'scheduled', next_run_at: null, last_run_at: null, last_error: null, latest_execution: null,
  profile: 'default', profile_name: 'default', is_default_profile: true, ...extra
})
const rs: CronRun[] = [
  { id: 'o1', source: 'cron_output', title: 'Run', preview: 'first output', started_at: Date.now() / 1000 - 10, ended_at: null, is_active: false },
  { id: 'o2', source: 'cron_output', title: 'Run', preview: 'second output', started_at: Date.now() / 1000 - 100, ended_at: null, is_active: false }
]

/** The hash drives the screen, as MobileApp does. */
function Harness() {
  const [hash, setHash] = useState(window.location.hash)
  useEffect(() => {
    const on = () => setHash(window.location.hash)
    window.addEventListener('hashchange', on)
    return () => window.removeEventListener('hashchange', on)
  }, [])
  const route = parseHash(hash) as Extract<MobileRoute, { tab: 'more' }>
  return (
    <PaneHostProvider value={{ openItem: vi.fn(), openTask: vi.fn(), open: vi.fn(), close: vi.fn(), selectedKey: null }}>
      <CronScreen path={route.path} />
    </PaneHostProvider>
  )
}

function open(hash: string, jobs = [job('a')]) {
  let list = jobs
  const api = {
    cronJobs: vi.fn(async () => list),
    cronRuns: vi.fn(async () => rs),
    cronPause: vi.fn(async () => {}),
    cronTrigger: vi.fn(async () => {}),
    cronDelete: vi.fn(async (id: string) => {
      list = list.filter((j) => j.id !== id)
    }),
    adminProfiles: vi.fn(async () => [])
  }
  window.nisso = api as unknown as NissoApi
  window.location.hash = hash
  render(<Harness />)
  return api
}

const at = (hash: string) => waitFor(() => expect(window.location.hash).toBe(hash))
const list = () => screen.queryByLabelText('List of runs')
const detail = () => document.querySelector('.rv-detail')
const run = (text: string) =>
  waitFor(() => {
    const b = Array.from(document.querySelectorAll<HTMLElement>('.rv-run')).find((x) => x.textContent?.includes(text))
    expect(b).toBeDefined()
    return b!
  })

beforeEach(() => {
  clearRunsCache()
  localStorage.clear()
  ;(window as unknown as { __NISSO_MOBILE__?: boolean }).__NISSO_MOBILE__ = true
})
afterEach(() => {
  delete (window as unknown as { __NISSO_MOBILE__?: boolean }).__NISSO_MOBILE__
  window.location.hash = ''
})

test('a job opens on its own screen; history back returns to the list', async () => {
  const api = open('#/more/cron')
  fireEvent.click(await screen.findByText('job-a'))
  await at('#/more/cron/job/default/a')
  fireEvent.click(await screen.findByRole('button', { name: 'Run now' }))
  await waitFor(() => expect(api.cronTrigger).toHaveBeenCalledWith('a', 'default'))
  act(() => window.history.back())
  await at('#/more/cron')
  expect(await screen.findByRole('tab', { name: 'List' })).toHaveAttribute('aria-selected', 'true')
})

test('opens on the job that a card of a chat asked for', async () => {
  writeCronJob({ profile: 'default', id: 'a' })
  open('#/more/cron')
  await at('#/more/cron/job/default/a')
  expect(await screen.findByRole('button', { name: 'Run now' })).toBeInTheDocument()
})

test('the switch pauses from the list without opening the job', async () => {
  const api = open('#/more/cron')
  fireEvent.click(await screen.findByRole('switch', { name: 'job-a enabled' }))
  await waitFor(() => expect(api.cronPause).toHaveBeenCalledWith('a', 'default'))
  expect(window.location.hash).toBe('#/more/cron')
})

test('deleting a job asks first, then goes back to the list', async () => {
  const api = open('#/more/cron')
  fireEvent.click(await screen.findByText('job-a'))
  fireEvent.click(await screen.findByRole('button', { name: 'Delete' }))
  expect(api.cronDelete).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Yes' }))
  await waitFor(() => expect(api.cronDelete).toHaveBeenCalledWith('a', 'default'))
  await at('#/more/cron')
  await waitFor(() => expect(screen.queryByText('job-a')).toBeNull())
})

test('a job that is gone says so', async () => {
  open('#/more/cron/job/default/zzz')
  expect(await screen.findByText(/no longer|not found/i)).toBeInTheDocument()
})

test('the Failed chip filters; Home can ask for it', async () => {
  localStorage.setItem('nisso.cron.filter', 'bad')
  open('#/more/cron', [job('a'), job('b', { last_error: 'boom' })])
  const chip = await screen.findByRole('button', { name: /Failed/ })
  expect(chip).toHaveAttribute('aria-pressed', 'true')
  expect(screen.queryByText('job-a')).toBeNull()
  fireEvent.click(chip)
  expect(screen.getByText('job-a')).toBeInTheDocument()
})

test('Runs is the other view of the same screen; a run opens on its own and back returns', async () => {
  open('#/more/cron')
  fireEvent.click(await screen.findByRole('tab', { name: 'Runs' }))
  await at('#/more/cron/runs')
  fireEvent.click(await run('second output'))
  await at('#/more/cron/runs/o2')
  await waitFor(() => expect(detail()?.textContent).toContain('second output'))
  expect(list()).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Runs' }))
  await at('#/more/cron/runs')
  await waitFor(() => expect(list()).not.toBeNull())
})

test('a reload on a run restores that run; an unknown one shows no other run', async () => {
  open('#/more/cron/runs/o2')
  await waitFor(() => expect(detail()?.textContent).toContain('second output'))
  act(() => {
    window.location.hash = '#/more/cron/runs/zzz'
  })
  await waitFor(() => expect(document.body.textContent).not.toContain('second output'))
  expect(document.body.textContent).not.toContain('first output')
})

test('two machines: the phone shows which machine runs the job and moves it from the job screen', async () => {
  const api = open('#/more/cron', [job('a', { runs_on: 'vps' })]) as ReturnType<typeof open> & { cronMove?: ReturnType<typeof vi.fn> }
  const move = vi.fn(async () => undefined)
  ;(window.nisso as unknown as { cronMove: typeof move }).cronMove = move
  expect(await screen.findByText('runs on the VPS')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: /job-a/ }))
  fireEvent.click(await screen.findByRole('button', { name: 'Move to the Mac' }))
  await waitFor(() => expect(move).toHaveBeenCalledWith('a', 'mac', 'default'))
  await waitFor(() => expect(api.cronJobs.mock.calls.length).toBeGreaterThan(1))
})

test('one machine: the phone shows no machine and no Move', async () => {
  open('#/more/cron/job/default/a')
  expect(await screen.findByRole('button', { name: 'Run now' })).toBeInTheDocument()
  expect(screen.queryByText(/runs on the/)).toBeNull()
  expect(screen.queryByRole('button', { name: /Move to/ })).toBeNull()
})
