import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { CronJob } from '../../shared/cron'
import type { NissoApi } from '../../shared/ipc'
import { PaneHostProvider } from '../shell/PaneHost'
import { RunsView } from './RunsView'
import type { RunItem } from './runsData'

vi.mock('../chat/ChatView', () => ({ ChatView: (p: { storedId: string | null }) => <div data-testid="chatview">{p.storedId}</div> }))

const NOW = new Date(2026, 10, 25, 10, 0).getTime()
const at = (d: number, h: number) => new Date(2026, 10, d, h, 0).getTime()
const job = (id: string): CronJob => ({
  id, name: `job-${id}`, prompt: '', schedule: { kind: 'cron', expr: '0 9 * * *', display: '0 9 * * *' }, schedule_display: '0 9 * * *',
  enabled: true, state: 'scheduled', next_run_at: null, last_run_at: null, last_error: null, latest_execution: null,
  profile: 'default', profile_name: 'default', is_default_profile: true
})
const run = (id: string, jobId: string, t: number, extra: Partial<RunItem> = {}): RunItem => ({
  id, jobId, jobName: `job-${jobId}`, profile: 'default', at: t, end: null, status: 'ok', preview: `out ${id}`, error: null,
  sessionId: id.startsWith('s') ? id : null,
  raw: { id, source: id.startsWith('s') ? 'cron' : 'cron_output', title: extra.status === 'bad' ? 'FAILED · boom' : 'Run', preview: '', started_at: t / 1000, ended_at: null, is_active: false }, ...extra
})
const runs = [
  run('s1', 'a', at(25, 9), { end: at(25, 9) + 58_000 }),
  run('x2', 'a', at(25, 8), { status: 'bad', error: 'ConnectionError boom', preview: 'ConnectionError boom' }),
  run('s3', 'b', at(24, 20)),
  run('s4', 'b', at(23, 7))
]
const jobs = [job('a'), job('b')]
const open = vi.fn()
const trigger = vi.fn(async () => {})

function mount(filter = {}) {
  window.nisso = { cronTrigger: trigger } as unknown as NissoApi
  return render(
    <PaneHostProvider value={{ openItem: vi.fn(), openTask: vi.fn(), open, close: vi.fn(), selectedKey: null }}>
      <RunsView jobs={jobs} runs={runs} filter={filter} now={NOW} onBack={vi.fn()} onChanged={vi.fn()} />
    </PaneHostProvider>
  )
}
beforeEach(() => { open.mockClear(); trigger.mockClear() })

test('groups by day with Today / Yesterday / long dated headers', () => {
  mount()
  expect(screen.getByText('Today')).toBeInTheDocument()
  expect(screen.getByText('Yesterday')).toBeInTheDocument()
  expect(screen.getByText('Monday, November 23')).toBeInTheDocument()
})

test('rows: status glyph, bot avatar, job name, "bot · duration", time; failed runs get a red error line', () => {
  const { container } = mount()
  const rows = [...container.querySelectorAll('.rv-run')]
  expect(rows).toHaveLength(4)
  const ok = rows.find((r) => r.textContent?.includes('job-a') && r.textContent.includes('09:00'))!
  expect(ok.querySelector('.rvr-g.ok')?.textContent).toBe('✓')
  expect(ok.querySelector('.cs-avatar')).not.toBeNull()
  expect(ok.querySelector('.rvr-sub')?.textContent).toBe('default · 58 s')
  const bad = rows.find((r) => r.querySelector('.rvr-g.bad'))!
  expect(bad.querySelector('.rvr-g')?.textContent).toBe('✗')
  expect(bad.querySelector('.rvr-err')?.textContent).toBe('ConnectionError boom')
})

test('a row opens the run in place of the list; the back link returns to the list', () => {
  const { container } = mount()
  fireEvent.click(container.querySelectorAll('.rv-run')[0])
  expect(screen.queryByLabelText('List of runs')).toBeNull()
  expect(screen.getByRole('heading', { level: 2 }).textContent).toBe('job-a')
  fireEvent.click(screen.getByRole('button', { name: /‹ Runs/ }))
  expect(screen.getByLabelText('List of runs')).toBeInTheDocument()
})

test('Failed filter and search narrow the list', () => {
  const { container } = mount()
  fireEvent.click(screen.getByRole('button', { name: /^Failed/ }))
  expect(container.querySelectorAll('.rv-run')).toHaveLength(1)
  fireEvent.click(screen.getByRole('button', { name: /^All/ }))
  fireEvent.change(screen.getByPlaceholderText('Search the outputs…'), { target: { value: 'out s3' } })
  expect(container.querySelectorAll('.rv-run')).toHaveLength(1)
})

test('Previous / Next move the selection within the list', () => {
  mount({ runId: 's1' })
  const head = () => screen.getByRole('heading', { level: 2 }).textContent
  expect(head()).toBe('job-a')
  fireEvent.click(screen.getByRole('button', { name: /Previous/ }))
  fireEvent.click(screen.getByRole('tab', { name: 'Log' }))
  expect(screen.getByLabelText('Log').textContent).toBe('ConnectionError boom')
  fireEvent.click(screen.getByRole('button', { name: /Next/ }))
  expect(screen.getByTestId('chatview')).toHaveTextContent('s1') // session run: messages first
  fireEvent.click(screen.getByRole('tab', { name: 'Result' }))
  expect(screen.getByLabelText('Result').textContent).toBe('out s1')
})

test('Resume in chat only for session runs and opens a chat tab', () => {
  mount({ runId: 'x2' })
  expect(screen.queryByRole('button', { name: 'Continue in chat' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: /Next/ }))
  fireEvent.click(screen.getByRole('button', { name: 'Continue in chat' }))
  expect(open).toHaveBeenCalledWith(expect.objectContaining({ kind: 'chat', sessionId: 's1', profile: 'default' }))
})

test('day filter shows only that day; Run again triggers the job', async () => {
  const { container } = mount({ day: at(24, 0) })
  expect(container.querySelectorAll('.rv-run')).toHaveLength(1)
  fireEvent.click(container.querySelector('.rv-run') as HTMLElement)
  fireEvent.click(screen.getByRole('button', { name: /Run again/ }))
  await waitFor(() => expect(trigger).toHaveBeenCalledWith('b', 'default'))
})

test('a session-backed run opens on its messages (read-only chat); output-only runs have no Messages tab', async () => {
  const jobs: CronJob[] = [{ id: 'a', name: 'job-a', prompt: 'p', schedule: { kind: 'cron', expr: '0 9 * * *', display: '' }, schedule_display: '', enabled: true, state: 'scheduled', next_run_at: null, last_run_at: null, last_error: null, latest_execution: null, profile: 'default', profile_name: 'default', is_default_profile: true }]
  const mk = (id: string, sessionId: string | null, at: number): RunItem => ({ id, jobId: 'a', jobName: 'job-a', profile: 'default', at, end: null, status: 'ok', preview: 'output', error: null, sessionId, raw: {} as never })
  const t = Date.now()
  const { container } = render(<RunsView jobs={jobs} runs={[mk('s9', 's9', t - 1000), mk('cron_output:x', null, t - 5000)]} filter={{}} now={t} onBack={vi.fn()} embedded />)
  fireEvent.click(container.querySelectorAll('.rv-run')[0])
  expect(await screen.findByTestId('chatview')).toHaveTextContent('s9')
  expect(screen.getByRole('tab', { name: 'Messages' })).toHaveAttribute('aria-selected', 'true')
  expect(screen.queryByRole('navigation', { name: 'Breadcrumb' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: /‹ Runs/ }))
  fireEvent.click(container.querySelectorAll('.rv-run')[1])
  expect(screen.queryByRole('tab', { name: 'Messages' })).toBeNull()
  expect(screen.getByRole('tab', { name: 'Result' })).toHaveAttribute('aria-selected', 'true')
})
