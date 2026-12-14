import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { NissoApi } from '../../shared/ipc'
import { IDLE_UPDATE_STATE, type UpdateState } from '../../shared/updates'
import { UpdatesSection, huVersionWords } from './UpdatesSection'

const BASE: UpdateState = { ...IDLE_UPDATE_STATE, current: '0.1.0', enabled: true }

function mount(initial: UpdateState, over: Record<string, unknown> = {}) {
  const subs = new Set<(s: UpdateState) => void>()
  const api = {
    updateState: vi.fn(async () => initial),
    onUpdateState: vi.fn((cb: (s: UpdateState) => void) => (subs.add(cb), () => void subs.delete(cb))),
    updateCheck: vi.fn(async () => ({ ...initial, phase: 'checking' })),
    updateDownload: vi.fn(async () => ({ ...initial, phase: 'downloading', percent: 0 })),
    updateRestart: vi.fn(async () => 'restarting'),
    updateSetAutoDownload: vi.fn(async (on: boolean) => ({ ...initial, autoDownload: on })),
    ...over
  }
  window.nisso = api as unknown as NissoApi
  render(<UpdatesSection />)
  return { api, push: (s: UpdateState) => act(() => subs.forEach((cb) => cb(s))) }
}

const current = () => screen.getByRole('region', { name: 'You are using' })

test('idle: the version, "This is the latest version" with the last check, and "Check for updates" checks now', async () => {
  const { api, push } = mount({ ...BASE, checkedAt: Date.now() - 5 * 60_000 })
  expect(await screen.findByText('Nisso 0.1.0')).toBeInTheDocument()
  expect(within(current()).getByRole('status')).toHaveTextContent('This is the latest version. Last checked: 5 min ago.')
  fireEvent.click(screen.getByRole('button', { name: 'Check for updates' }))
  await waitFor(() => expect(api.updateCheck).toHaveBeenCalled())
  expect(await screen.findByText('Looking for a new version…')).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Check for updates' })).toBeDisabled()
  push({ ...BASE, phase: 'downloading', version: '0.1.1', percent: 37 })
  expect(screen.getByText('Downloading the new version (0.1.1)… 37%')).toBeInTheDocument()
  push({ ...BASE, phase: 'error', error: '⟦updates.checkFailed⟧{}' })
  expect(screen.getByText("Could not check right now. I'll try again later.")).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Check for updates' })).toBeEnabled()
})

test('never checked, and a dev build', async () => {
  const { push } = mount(BASE)
  expect(await screen.findByText('This is the latest version I know of. Not checked yet.')).toBeInTheDocument()
  push({ ...BASE, enabled: false })
  expect(screen.getByText('This Nisso does not update itself (development build).')).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Check for updates' })).toBeDisabled()
})

test('ready: the status, "Restart and update", and the notes in the UI language', async () => {
  const { api } = mount({ ...BASE, phase: 'ready', version: '0.1.1', notes: { hu: ['Faster start', 'New Updates page'], en: ['Faster start', 'New Updates page'] } })
  expect(await screen.findByText('New version ready: 0.1.1. One restart and it runs.')).toBeInTheDocument()
  const notes = screen.getByRole('region', { name: "What's new in 0.1.1?" })
  expect(within(notes).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['Faster start', 'New Updates page'])
  fireEvent.click(screen.getByRole('button', { name: 'Restart and update' }))
  await waitFor(() => expect(api.updateRestart).toHaveBeenCalledWith(false))
})

test('ready while a bot works: asks first', async () => {
  const { api } = mount({ ...BASE, phase: 'ready', version: '0.1.1' }, { updateRestart: vi.fn(async (force?: boolean) => (force ? 'restarting' : 'confirm')) })
  fireEvent.click(await screen.findByRole('button', { name: 'Restart and update' }))
  const ask = await screen.findByRole('alertdialog', { name: 'A bot is working' })
  fireEvent.click(within(ask).getByRole('button', { name: 'Restart now' }))
  await waitFor(() => expect(api.updateRestart).toHaveBeenLastCalledWith(true))
})

test('no notes: the third card is hidden', async () => {
  mount({ ...BASE, phase: 'ready', version: '0.1.1' })
  await screen.findByText('Nisso 0.1.0')
  expect(screen.queryByRole('region', { name: /What's new/ })).toBeNull()
})

test('available: "Download" downloads', async () => {
  const { api } = mount({ ...BASE, phase: 'available', version: '0.1.1', autoDownload: false })
  expect(await screen.findByText('New version available: 0.1.1.')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Download' }))
  await waitFor(() => expect(api.updateDownload).toHaveBeenCalled())
})

test('the automatic-download switch is stored; a failed save flips it back', async () => {
  const { api } = mount(BASE)
  const sw = await screen.findByRole('switch', { name: 'Download updates automatically' })
  expect(sw).toHaveAttribute('aria-checked', 'true')
  expect(screen.getByText(/checks for a new version a few times a day/)).toBeInTheDocument()
  fireEvent.click(sw)
  await waitFor(() => expect(api.updateSetAutoDownload).toHaveBeenCalledWith(false))
  await waitFor(() => expect(sw).toHaveAttribute('aria-checked', 'false'))
  api.updateSetAutoDownload.mockRejectedValueOnce(new Error('x'))
  fireEvent.click(sw)
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not save the setting.')
  expect(sw).toHaveAttribute('aria-checked', 'false')
})

test('the Hungarian article and suffix of a version', () => {
  const w = (v: string) => {
    const { article, suffix } = huVersionWords(v)
    return `${article} ${v}-${suffix}`
  }
  expect(w('0.1.1')).toBe('a 0.1.1-ben')
  expect(w('0.1.0')).toBe('a 0.1.0-ban')
  expect(w('1.2.3')).toBe('az 1.2.3-ban')
  expect(w('5.0.6')).toBe('az 5.0.6-ban')
  expect(w('2.0.10')).toBe('a 2.0.10-ben')
  expect(w('2.0.20')).toBe('a 2.0.20-ban')
  expect(w('2.0.100')).toBe('a 2.0.100-ban')
  expect(w('2.0.1000')).toBe('a 2.0.1000-ben')
  expect(w('12.0.7')).toBe('a 12.0.7-ben')
})
