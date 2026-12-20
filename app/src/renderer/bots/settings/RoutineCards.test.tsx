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

test('each job says which machine runs it, and moving it is on its ⋯ menu; the list is read again after the move', async () => {
  expect(routineLine(job({ runs_on: 'mac' }), now)).toContain('runs on the Mac')
  expect(routineLine(job({ runs_on: 'vps', enabled: false, state: 'paused' }), now)).toContain('runs on the VPS')
  expect(routineLine(job({ runs_on: 'vps', moving: true }), now)).toContain('moving to the VPS…')
  const api = { cronMove: vi.fn(async () => undefined) }
  window.nisso = api as unknown as NissoApi
  const onChanged = vi.fn()
  render(<RoutineCards jobs={[job({ runs_on: 'mac' })]} onChanged={onChanged} onEdit={vi.fn()} onNew={vi.fn()} />)
  fireEvent.click(screen.getByRole('button', { name: 'More: Weekly SEO-report' }))
  expect(within(screen.getByRole('menu')).queryByRole('menuitem', { name: 'Move to the Mac' })).toBeNull()
  fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: 'Move to the VPS' }))
  await waitFor(() => expect(api.cronMove).toHaveBeenCalledWith('j1', 'vps', 'vesper'))
  await waitFor(() => expect(onChanged).toHaveBeenCalled())
})

test('with one machine (no runs_on) there is no machine label and no move item; a moving job has no move item', () => {
  window.nisso = {} as unknown as NissoApi
  expect(routineLine(job({}), now)).not.toMatch(/runs on|moving/)
  const { unmount } = render(<RoutineCards jobs={[job({})]} onChanged={vi.fn()} onEdit={vi.fn()} onNew={vi.fn()} />)
  fireEvent.click(screen.getByRole('button', { name: 'More: Weekly SEO-report' }))
  expect(within(screen.getByRole('menu')).queryByRole('menuitem', { name: /Move to/ })).toBeNull()
  unmount()
  render(<RoutineCards jobs={[job({ runs_on: 'vps', moving: true })]} onChanged={vi.fn()} onEdit={vi.fn()} onNew={vi.fn()} />)
  fireEvent.click(screen.getByRole('button', { name: 'More: Weekly SEO-report' }))
  expect(within(screen.getByRole('menu')).queryByRole('menuitem', { name: /Move to/ })).toBeNull()
})

test('a move cannot be sent twice while on its way, and the list is read again after a failed one too', async () => {
  let fail: (e: Error) => void = () => undefined
  const api = { cronMove: vi.fn(() => new Promise<void>((_r, j) => (fail = j))) }
  window.nisso = api as unknown as NissoApi
  const onChanged = vi.fn()
  render(<RoutineCards jobs={[job({ runs_on: 'mac' })]} onChanged={onChanged} onEdit={vi.fn()} onNew={vi.fn()} />)
  fireEvent.click(screen.getByRole('button', { name: 'More: Weekly SEO-report' }))
  fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: 'Move to the VPS' }))
  fireEvent.click(screen.getByRole('button', { name: 'More: Weekly SEO-report' }))
  const again = within(screen.getByRole('menu')).getByRole('menuitem', { name: 'Move to the VPS' })
  expect(again).toBeDisabled()
  fireEvent.click(again)
  expect(api.cronMove).toHaveBeenCalledTimes(1)
  fail(new Error('away'))
  await waitFor(() => expect(onChanged).toHaveBeenCalled())
  expect(await screen.findByRole('alert')).toBeInTheDocument()
})
