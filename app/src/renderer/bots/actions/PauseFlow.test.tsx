import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { NissoApi } from '../../../shared/ipc'
import { resumeBot, usePauseFlow } from './PauseFlow'
import { clearBotToast, currentBotToast } from './toast'

const bot = { name: 'sage', displayName: 'Sage' }
const life = { name: 'sage', paused: true, pausedAt: 1, pausedJobs: [], gatewayRunning: false }

function Host() {
  const f = usePauseFlow()
  return (
    <>
      <button type="button" onClick={() => void f.pause(bot)}>
        pause
      </button>
      {f.dialog}
    </>
  )
}

function mount(pause: (name: string, interrupt?: boolean) => Promise<unknown>) {
  const api = { botPause: vi.fn(pause), botResume: vi.fn(async () => ({ ok: true, life: { ...life, paused: false } })) }
  window.nisso = api as unknown as NissoApi
  render(<Host />)
  return api
}

afterEach(() => clearBotToast())

test('pause → the mockup toast; Undo resumes', async () => {
  const api = mount(async () => ({ ok: true, life }))
  fireEvent.click(screen.getByText('pause'))
  await waitFor(() => expect(currentBotToast()?.text).toBe('Sage paused. The ⋯ menu now shows Resume.'))
  act(() => currentBotToast()!.action!.run())
  await waitFor(() => expect(api.botResume).toHaveBeenCalledWith('sage'))
})

test('a live session asks first; confirming interrupts', async () => {
  const api = mount(async (_n, interrupt) => (interrupt ? { ok: true, life } : { ok: false, reason: 'live-session', message: 'busy' }))
  fireEvent.click(screen.getByText('pause'))
  expect(await screen.findByText('A live conversation would be cut off. Interrupt it and pause Sage?')).toBeInTheDocument()
  expect(currentBotToast()).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Interrupt and pause' }))
  await waitFor(() => expect(api.botPause).toHaveBeenLastCalledWith('sage', true))
  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
})

test('Cancel on the live-session question pauses nothing', async () => {
  const api = mount(async () => ({ ok: false, reason: 'live-session', message: 'busy' }))
  fireEvent.click(screen.getByText('pause'))
  fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }))
  expect(api.botPause).toHaveBeenCalledTimes(1)
  expect(screen.queryByRole('alertdialog')).toBeNull()
})

test('a refusal shows its message', async () => {
  mount(async () => ({ ok: false, reason: 'refused', message: 'The main assistant cannot be paused or deleted.' }))
  fireEvent.click(screen.getByText('pause'))
  await waitFor(() => expect(currentBotToast()).toMatchObject({ tone: 'bad', text: 'The main assistant cannot be paused or deleted.' }))
})

test('a refusal 409 is a toast, never the interrupt question; the server text stays on hover', async () => {
  mount(async () => ({ ok: false, reason: 'refused', message: "The engine did not allow stopping the bot's gateway.", detail: 'standalone rescan' }))
  fireEvent.click(screen.getByText('pause'))
  await waitFor(() => expect(currentBotToast()).toMatchObject({ tone: 'bad', text: "The engine did not allow stopping the bot's gateway.", detail: 'standalone rescan' }))
  expect(screen.queryByRole('alertdialog')).toBeNull()
})

test('a resume that only half worked says so instead of "is working again", and drops the pause toast', async () => {
  const api = mount(async () => ({ ok: true, life }))
  api.botResume.mockResolvedValueOnce({ ok: true, life: { ...life, paused: false }, warn: 'the gateway did not start.' } as never)
  fireEvent.click(screen.getByText('pause'))
  await waitFor(() => expect(currentBotToast()?.action?.label).toBe('Undo'))
  act(() => currentBotToast()!.action!.run())
  await waitFor(() => expect(currentBotToast()).toMatchObject({ tone: 'bad', text: 'Sage resumed. the gateway did not start.' }))
})

test('resumeBot drops a pause toast still on screen', async () => {
  mount(async () => ({ ok: true, life }))
  fireEvent.click(screen.getByText('pause'))
  await waitFor(() => expect(currentBotToast()?.action?.label).toBe('Undo'))
  const p = resumeBot(bot)
  expect(currentBotToast()).toBeNull()
  await p
  expect(currentBotToast()?.text).toBe('Sage is working again.')
})
