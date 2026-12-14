import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { NissoApi } from '../../../shared/ipc'
import { NavProvider, type Nav } from '../../shell/Nav'
import { DeleteBotDialog } from './DeleteBotDialog'
import { clearBotToast, currentBotToast } from './toast'

function mount(over: Record<string, unknown> = {}) {
  const api = {
    botDeletePreview: vi.fn(async () => ({
      id: 'sage', displayName: 'Sage', sessions: 6, skills: 14, alias: true, kanbanTasks: 2,
      cronJobs: [{ id: 'a', name: 'Weekly source collection' }, { id: 'b', name: 'Watching competitor blogs' }],
      channels: [{ platform: 'telegram', label: 'Telegram' }]
    })),
    botDelete: vi.fn(async () => ({ settlementPending: false, retryCommand: null })),
    botExport: vi.fn(async () => null),
    botProfiles: vi.fn(async () => []),
    bots: vi.fn(async () => []),
    ...over
  }
  window.nisso = api as unknown as NissoApi
  const nav = { route: 'bots', navigate: vi.fn(), openSession: vi.fn(), openBot: vi.fn(), openFile: vi.fn(), consumeReveal: vi.fn() } as unknown as Nav
  const onClose = vi.fn()
  const onPause = vi.fn()
  render(
    <NavProvider value={nav}>
      <DeleteBotDialog bot={{ name: 'sage', displayName: 'Sage' }} onClose={onClose} onPause={onPause} />
    </NavProvider>
  )
  return { api, nav, onClose, onPause }
}

afterEach(() => clearBotToast())

test('lists what goes and what stays from the preview', async () => {
  mount()
  expect(await screen.findByText('6 conversations and every run')).toBeInTheDocument()
  expect(screen.getByText('14 skills and its own changes')).toBeInTheDocument()
  expect(screen.getByText('2 scheduled jobs')).toBeInTheDocument()
  expect(screen.getByText('Weekly source collection, Watching competitor blogs')).toBeInTheDocument()
  expect(screen.getByText('Telegram connection')).toBeInTheDocument()
  expect(screen.getByText('The sage command')).toBeInTheDocument()
  expect(screen.getByText('The Telegram bot')).toBeInTheDocument()
  expect(screen.getByText('2 tasks are left without an owner; you can hand them to someone else')).toBeInTheDocument()
})

test('Delete for good stays off until the exact name is typed; then deletes with it', async () => {
  const { api, nav, onClose } = mount()
  const del = screen.getByRole('button', { name: 'Delete for good' })
  expect(del).toBeDisabled()
  fireEvent.change(screen.getByLabelText('Bot name to confirm'), { target: { value: 'Sage' } })
  expect(del).toBeDisabled()
  fireEvent.click(del)
  expect(api.botDelete).not.toHaveBeenCalled()
  fireEvent.change(screen.getByLabelText('Bot name to confirm'), { target: { value: 'sage' } })
  expect(del).toBeEnabled()
  fireEvent.click(del)
  await waitFor(() => expect(api.botDelete).toHaveBeenCalledWith('sage', 'sage'))
  await waitFor(() => expect(nav.navigate).toHaveBeenCalledWith('bots'))
  expect(onClose).toHaveBeenCalled()
  expect(currentBotToast()?.text).toBe('Sage deleted.')
})

test('while deleting: Delete… and nothing can close it', async () => {
  let done!: () => void
  const { onClose } = mount({ botDelete: vi.fn(() => new Promise((r) => (done = () => r({ settlementPending: false, retryCommand: null })))) })
  fireEvent.change(screen.getByLabelText('Bot name to confirm'), { target: { value: 'sage' } })
  fireEvent.click(screen.getByRole('button', { name: 'Delete for good' }))
  expect(await screen.findByRole('button', { name: 'Deleting…' })).toBeDisabled()
  expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled()
  fireEvent.keyDown(window, { key: 'Escape' })
  expect(onClose).not.toHaveBeenCalled()
  done()
  await waitFor(() => expect(onClose).toHaveBeenCalled())
})

test('settlement pending: the toast says so, without the engine command', async () => {
  mount({ botDelete: vi.fn(async () => ({ settlementPending: true, retryCommand: 'hermes profile delete sage' })) })
  fireEvent.change(screen.getByLabelText('Bot name to confirm'), { target: { value: 'sage' } })
  fireEvent.click(screen.getByRole('button', { name: 'Delete for good' }))
  await waitFor(() => expect(currentBotToast()?.text).toBe('Deleted. The engine is still settling a few links.'))
})

test('a refusal from main is shown, the dialog stays', async () => {
  const { onClose } = mount({ botDelete: vi.fn(async () => Promise.reject(new Error('[confirm] The typed name does not match.'))) })
  fireEvent.change(screen.getByLabelText('Bot name to confirm'), { target: { value: 'sage' } })
  fireEvent.click(screen.getByRole('button', { name: 'Delete for good' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('The typed name does not match.')
  expect(onClose).not.toHaveBeenCalled()
})

test('a server error mid-delete says it may be half done, and re-reads the list', async () => {
  const { api, onClose } = mount({ botDelete: vi.fn(async () => Promise.reject(new Error('[http] The engine returned an error (500).'))) })
  fireEvent.change(screen.getByLabelText('Bot name to confirm'), { target: { value: 'sage' } })
  const before = api.bots.mock.calls.length
  fireEvent.click(screen.getByRole('button', { name: 'Delete for good' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('The delete was interrupted; the bot may have stopped')
  await waitFor(() => expect(api.bots.mock.calls.length).toBeGreaterThan(before))
  expect(onClose).not.toHaveBeenCalled()
})

test('no conversations: "No conversations; every run"', async () => {
  mount({ botDeletePreview: vi.fn(async () => ({ id: 'sage', displayName: 'Sage', sessions: 0, skills: 0, alias: false, kanbanTasks: 0, cronJobs: [], channels: [] })) })
  expect(await screen.findByText('No conversations; every run')).toBeInTheDocument()
})

test('Pause instead hands over to pause', () => {
  const { onPause, api } = mount()
  fireEvent.click(screen.getByRole('button', { name: 'Pause it instead' }))
  expect(onPause).toHaveBeenCalled()
  expect(api.botDelete).not.toHaveBeenCalled()
})
