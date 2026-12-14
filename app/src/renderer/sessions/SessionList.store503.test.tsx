import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { SessionListItem, SessionsPage } from '../../shared/chat'
import type { NissoApi } from '../../shared/ipc'
import { encodeError } from '../../shared/i18n/errors'
import { SessionList } from './SessionList'

const row = (id: string): SessionListItem => ({ id, title: `Title ${id}`, preview: null, lastActive: 1_700_000_000, source: 'desktop', profile: 'default' })

function mount(sessionsPage: ReturnType<typeof vi.fn>) {
  window.nisso = {
    sessions: vi.fn(async () => {
      throw new Error('sessions() must not be used when sessionsPage exists')
    }),
    sessionsPage,
    sessionUpdate: vi.fn(async () => {}),
    sessionDelete: vi.fn(async () => {}),
    onChatEvent: vi.fn(() => () => {})
  } as unknown as NissoApi
  return render(<SessionList selectedId={null} onSelect={vi.fn()} onNew={vi.fn()} />)
}

const page = (state: SessionsPage['state'], sessions: SessionListItem[] = []): SessionsPage => ({ sessions, state })

test('engine still starting: says so instead of "no conversations", and checks again soon', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  try {
    const sessionsPage = vi.fn().mockResolvedValueOnce(page('starting')).mockResolvedValue(page('ready', [row('a')]))
    mount(sessionsPage)
    expect(await screen.findByText('The engine is still starting; your conversations will appear shortly.')).toBeInTheDocument()
    expect(screen.queryByText('No conversations yet.')).toBeNull()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000)
    })
    expect(await screen.findByText('Title a')).toBeInTheDocument()
    expect(screen.queryByText('The engine is still starting; your conversations will appear shortly.')).toBeNull()
  } finally {
    vi.useRealTimers()
  }
})

test('busy store: a soft "try again" with a button that reloads', async () => {
  const sessionsPage = vi.fn().mockResolvedValueOnce(page('busy')).mockResolvedValue(page('ready', [row('b')]))
  mount(sessionsPage)
  expect(await screen.findByText("Conversations can't be loaded right now.")).toBeInTheDocument()
  await userEvent.click(screen.getByRole('button', { name: 'Try again' }))
  expect(await screen.findByText('Title b')).toBeInTheDocument()
})

test('corrupt store: the localized repair message', async () => {
  mount(vi.fn().mockRejectedValue(new Error(encodeError('sessions.storeCorrupt'))))
  expect(await screen.findByText(/The conversation store is damaged/)).toBeInTheDocument()
})
