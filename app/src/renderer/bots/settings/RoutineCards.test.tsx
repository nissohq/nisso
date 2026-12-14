import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { CronJob } from '../../../shared/cron'
import type { NissoApi } from '../../../shared/ipc'
import { RoutineCards, routineLine } from './RoutineCards'

const now = new Date(2026, 11, 9, 12, 0).getTime()
const job = (over: Partial<CronJob>): CronJob =>
  ({
    id: 'j1', name: 'Weekly SEO-report', prompt: 'p', schedule: { kind: 'cron', expr: '0 8 * * 1', display: '0 8 * * 1' }, schedule_display: '0 8 * * 1',
    enabled: true, state: 'scheduled', next_run_at: new Date(2026, 11, 14, 8).getTime() / 1000, last_run_at: new Date(2026, 11, 7, 8).getTime() / 1000,
    last_error: null, latest_execution: { id: 'e', status: 'success', error: null }, profile: 'vesper', profile_name: 'Vesper', is_default_profile: false, ...over
  }) as CronJob

test('the line reads like the mockup: schedule · last · next; a failed run names its error', () => {
  expect(routineLine(job({}), now)).toBe(`${routineLine(job({}), now).split(' · ')[0]} · last Dec 7 · next Dec 14`)
  expect(routineLine(job({}), now)).not.toContain('0 8 * * 1')
  expect(routineLine(job({ last_error: '429', latest_execution: { id: 'e', status: 'error', error: '429' } as never }), now)).toContain('Dec 7: 429')
})

test('card rows: Run now, the switch, and ⋯ › Delete with a confirm', async () => {
  const api = { cronTrigger: vi.fn(async () => ({})), cronPause: vi.fn(async () => ({})), cronResume: vi.fn(), cronDelete: vi.fn(async () => ({})) }
  window.nisso = api as unknown as NissoApi
  const onChanged = vi.fn()
  render(<RoutineCards jobs={[job({})]} onChanged={onChanged} onEdit={vi.fn()} onNew={vi.fn()} />)
  expect(screen.queryByRole('table')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Run now' }))
  await waitFor(() => expect(api.cronTrigger).toHaveBeenCalledWith('j1', 'vesper'))
  fireEvent.click(screen.getByRole('switch', { name: 'Weekly SEO-report on' }))
  await waitFor(() => expect(api.cronPause).toHaveBeenCalledWith('j1', 'vesper'))
  fireEvent.click(screen.getByRole('button', { name: 'More: Weekly SEO-report' }))
  fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: 'Delete' }))
  expect(api.cronDelete).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Yes' }))
  await waitFor(() => expect(api.cronDelete).toHaveBeenCalledWith('j1', 'vesper'))
})
