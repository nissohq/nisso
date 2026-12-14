import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { SessionListItem } from '../../../shared/chat'
import { App } from '../../App'
import { mockChatApi } from '../../chat/testApi'

const now = Math.floor(Date.now() / 1000)
const bots = [
  { name: 'default', displayName: 'Nisso', state: 'idle' as const },
  { name: 'nim', displayName: 'Nim', state: 'idle' as const, lastActive: now - 720 }
]
const row = (id: string, title: string): SessionListItem => ({ id, title, preview: null, lastActive: now - 60, source: 'gui', profile: 'nim' })

function mount() {
  const m = mockChatApi()
  const sessions = vi.fn(async (q: { profile?: string }) => (q.profile === 'nim' ? [row('n1', 'Blog template'), row('n2', 'Other topic')] : []))
  Object.assign(m.api, {
    getConn: vi.fn(async () => ({ server: 'up', auth: 'signed-in' })),
    onConn: vi.fn(() => () => {}),
    inbox: vi.fn(async () => []),
    onInbox: vi.fn(() => () => {}),
    onOpenItem: vi.fn(() => () => {}),
    onOpenHome: vi.fn(() => () => {}),
    bots: vi.fn(async () => bots),
    recentSessions: vi.fn(async () => []),
    sessions,
    cronJobs: vi.fn(async () => []),
    adminProfiles: vi.fn(async () => []),
    botLifecycle: vi.fn(async () => [])
  })
  return { ...m, sessions }
}

/** The Team group in the sidebar. */
const team = async () => within(await screen.findByRole('region', { name: 'Team' }))

beforeEach(() => localStorage.clear())

test('a bot in the sidebar opens its home: composer, earlier conversations, a way to the settings page', async () => {
  const m = mount()
  render(<App />)
  await userEvent.click(await (await team()).findByRole('button', { name: 'Nim' }))
  const main = within(screen.getByRole('main'))
  expect(await main.findByRole('heading', { name: 'Nim' })).toBeInTheDocument()
  expect(main.getByRole('textbox', { name: 'New message to Nim' })).toBeInTheDocument()
  expect(await main.findByRole('button', { name: /Blog template/ })).toBeInTheDocument()
  await userEvent.click(main.getByRole('button', { name: /Other topic/ }))
  await waitFor(() => expect(m.api.chatOpen).toHaveBeenCalledWith('n2', 'nim'))
})

test('Settings opens the bot settings page', async () => {
  mount()
  render(<App />)
  await userEvent.click(await (await team()).findByRole('button', { name: 'Nim' }))
  await userEvent.click(await within(screen.getByRole('main')).findByRole('button', { name: 'Settings' }))
  expect(await screen.findByRole('navigation', { name: 'Bot sections' })).toBeInTheDocument()
})

test('sending a message opens the new conversation with the message already sent', async () => {
  const m = mount()
  render(<App />)
  await userEvent.click(await (await team()).findByRole('button', { name: 'Nim' }))
  const box = await within(screen.getByRole('main')).findByRole('textbox', { name: 'New message to Nim' })
  await userEvent.type(box, 'Write a blog post{Enter}')
  await waitFor(() => expect((m.api.chatCreate.mock.calls as unknown[][])[0]?.[0]).toBe('nim'))
  await waitFor(() => expect((m.api.chatSubmit.mock.calls as unknown[][])[0]?.slice(0, 2)).toEqual(['new1', 'Write a blog post']))
  expect(m.api.chatSubmit).toHaveBeenCalledTimes(1)
})
