import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { CronJob } from '../../shared/cron'
import type { NissoApi } from '../../shared/ipc'
import { ManagedProfileContext } from '../manage/ManagedProfile'
import { Cron } from '../pages/Cron'
import { CronDialog, suggestName } from './CronDialog'
import { clearRunsCache } from './runsData'

const prof = (name: string) => ({ name, displayName: name, isDefault: name === 'default', model: null, provider: null, skillCount: 0, description: null })
const job = (id: string, extra: Partial<CronJob> = {}): CronJob => ({
  id, name: `job-${id}`, prompt: `prompt of ${id}`, schedule: { kind: 'cron', expr: '0 9 * * 1', display: '0 9 * * 1' }, schedule_display: '0 9 * * 1',
  enabled: true, state: 'scheduled', next_run_at: null, last_run_at: null, last_error: null, latest_execution: null,
  profile: 'nim', profile_name: 'nim', is_default_profile: false, ...extra
})

function api(extra: Record<string, unknown> = {}) {
  const a = {
    cronCreate: vi.fn(async () => ({ id: 'new1' })),
    cronUpdate: vi.fn(async () => ({})),
    cronTrigger: vi.fn(async () => {}),
    cronRuns: vi.fn(async () => []),
    cronJobs: vi.fn(async () => []),
    adminProfiles: vi.fn(async () => [prof('default'), prof('nim')]),
    ...extra
  }
  window.nisso = a as unknown as NissoApi
  return a
}

function mount(j?: CronJob) {
  const onClose = vi.fn()
  const onSaved = vi.fn()
  render(
    <ManagedProfileContext.Provider value={{ profile: 'default', setProfile: () => {} }}>
      <CronDialog job={j} onClose={onClose} onSaved={onSaved} />
    </ManagedProfileContext.Provider>
  )
  return { onClose, onSaved }
}

beforeEach(() => clearRunsCache())

test('suggestName: first four words, ASCII-folded', () => {
  expect(suggestName('Look at the Search Console data of pelda.co')).toBe('look-at-the-search')
  expect(suggestName('')).toBe('')
})

test('weekly pick previews "Every Monday at 9:00" with the cron expression; name follows the prompt until edited', async () => {
  api()
  mount()
  fireEvent.click(screen.getByRole('button', { name: 'Weekly' }))
  expect(screen.getByText('Every Monday at 9:00 AM')).toBeInTheDocument()
  expect(screen.getByText('0 9 * * 1')).toBeInTheDocument()
  fireEvent.change(screen.getByLabelText('What should it do?'), { target: { value: 'Make the weekly SEO report now' } })
  expect(screen.getByLabelText(/^Name/)).toHaveValue('make-the-weekly-seo')
  fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: 'own' } })
  fireEvent.change(screen.getByLabelText('What should it do?'), { target: { value: 'something mas' } })
  expect(screen.getByLabelText(/^Name/)).toHaveValue('own')
  fireEvent.click(screen.getByRole('button', { name: 'Wed' }))
  expect(screen.getByText('Every Monday and Wednesday at 9:00 AM')).toBeInTheDocument()
})

test('no channel target: the dialog offers no delivery choice and never asks for targets', async () => {
  const cronDeliveryTargets = vi.fn(async () => [{ id: 'telegram', name: 'Telegram', home_target_set: true }])
  api({ cronDeliveryTargets })
  mount()
  await screen.findByLabelText(/^Who/)
  expect(screen.queryByLabelText('Where should it send the result?')).toBeNull()
  expect(screen.queryByRole('option', { name: 'Telegram' })).toBeNull()
  expect(cronDeliveryTargets).not.toHaveBeenCalled()
})

test('a template sets the schedule', () => {
  api()
  mount()
  fireEvent.click(screen.getByRole('button', { name: 'Watcher every 15 minutes' }))
  expect(screen.getByText('Every 15 minutes')).toBeInTheDocument()
  expect(screen.getByText('*/15 * * * *')).toBeInTheDocument()
})

test('create posts the built cron, then triggers once when the checkbox is on', async () => {
  const a = api()
  const { onSaved, onClose } = mount()
  fireEvent.click(screen.getByRole('button', { name: 'Weekly' }))
  fireEvent.change(screen.getByLabelText('What should it do?'), { target: { value: 'do it' } })
  fireEvent.click(screen.getByLabelText(/run it once/i))
  fireEvent.click(screen.getByRole('button', { name: 'Create' }))
  await waitFor(() => expect(a.cronCreate).toHaveBeenCalledWith(expect.objectContaining({ schedule: '0 9 * * 1', prompt: 'do it', name: 'do-it', deliver: 'local' }), 'default'))
  await waitFor(() => expect(a.cronTrigger).toHaveBeenCalledWith('new1', 'default'))
  expect(onSaved).toHaveBeenCalled()
  expect(onClose).toHaveBeenCalled()
})

test('create without the checkbox does not trigger; an empty prompt is rejected', async () => {
  const a = api()
  mount()
  fireEvent.click(screen.getByRole('button', { name: 'Create' }))
  expect(await screen.findByRole('alert')).toBeInTheDocument()
  expect(a.cronCreate).not.toHaveBeenCalled()
  fireEvent.change(screen.getByLabelText('What should it do?'), { target: { value: 'x' } })
  fireEvent.click(screen.getByRole('button', { name: 'Create' }))
  await waitFor(() => expect(a.cronCreate).toHaveBeenCalled())
  expect(a.cronTrigger).not.toHaveBeenCalled()
})

test('edit mode prefills the job and calls cronUpdate with the job profile', async () => {
  const a = api()
  const { onSaved } = mount(job('a'))
  expect(screen.getByRole('dialog', { name: 'Edit routine' })).toBeInTheDocument()
  expect(screen.getByLabelText(/^Name/)).toHaveValue('job-a')
  expect(screen.getByText('Every Monday at 9:00 AM')).toBeInTheDocument()
  fireEvent.change(screen.getByLabelText('What should it do?'), { target: { value: 'new prompt' } })
  expect(screen.getByLabelText(/^Name/)).toHaveValue('job-a')
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  await waitFor(() => expect(a.cronUpdate).toHaveBeenCalledWith('a', { name: 'job-a', prompt: 'new prompt' }, 'nim'))
  expect(onSaved).toHaveBeenCalled()
  expect(a.cronCreate).not.toHaveBeenCalled()
})

test('editing a one-time job without touching the schedule sends no schedule', async () => {
  const a = api()
  mount(job('o', { schedule: { kind: 'once', expr: '', display: 'once at 2026-12-01 09:00' } as CronJob['schedule'], schedule_display: 'once at 2026-12-01 09:00' }))
  fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: 'renamed' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  await waitFor(() => expect(a.cronUpdate).toHaveBeenCalled())
  const patch = (a.cronUpdate.mock.calls[0] as unknown[])[1] as Record<string, unknown>
  expect(patch).not.toHaveProperty('schedule')
  expect(patch.name).toBe('renamed')
})

test('changing the schedule in edit mode sends it', async () => {
  const a = api()
  mount(job('a'))
  fireEvent.click(screen.getByRole('button', { name: 'Wed' }))
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  await waitFor(() => expect(a.cronUpdate).toHaveBeenCalledWith('a', expect.objectContaining({ schedule: '0 9 * * 1,3' }), 'nim'))
})

test('minutes input is clamped to 1-59', () => {
  api()
  mount()
  fireEvent.click(screen.getByRole('button', { name: 'Every few minutes' }))
  const inp = screen.getByLabelText('Minutes')
  fireEvent.change(inp, { target: { value: '90' } })
  expect(inp).toHaveValue(59)
  fireEvent.change(inp, { target: { value: '-5' } })
  expect(inp).toHaveValue(1)
})

test('Escape closes', () => {
  api()
  const { onClose } = mount()
  fireEvent.keyDown(document, { key: 'Escape' })
  expect(onClose).toHaveBeenCalled()
})

test('Cron page: "New" opens the dialog; Edit on a job opens it in edit mode', async () => {
  api({ cronJobs: vi.fn(async () => [job('a')]) })
  render(<Cron />)
  await screen.findByText('job-a')
  fireEvent.click(screen.getByRole('button', { name: 'New' }))
  expect(screen.getByRole('dialog', { name: 'New routine' })).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Close' }))
  expect(screen.queryByRole('dialog')).toBeNull()
  fireEvent.click(screen.getByText('job-a'))
  fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
  const d = screen.getByRole('dialog', { name: 'Edit routine' })
  expect(within(d).getByLabelText(/^Name/)).toHaveValue('job-a')
})
