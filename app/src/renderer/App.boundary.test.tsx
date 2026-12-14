import { openBotsPage } from './test-utils/nav'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { NissoApi } from '../shared/ipc'
import { App } from './App'

// The Bots page crashes on render: only the page area shows the fallback, the rail keeps working.
vi.mock('./pages/Bots', () => ({
  Bots: () => {
    throw new Error('bumm')
  }
}))

test('a crashing page route shows the fallback inside the page, not a blank app', async () => {
  const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
  window.nisso = {
    getConn: vi.fn(async () => ({ server: 'up', auth: 'signed-in' })),
    onConn: vi.fn(() => () => {}),
    inbox: vi.fn(async () => []),
    onInbox: vi.fn(() => () => {}),
    recentSessions: vi.fn(async () => []),
    sessions: vi.fn(async () => []),
    bots: vi.fn(async () => []),
    onOpenItem: vi.fn(() => () => {}),
    onOpenHome: vi.fn(() => () => {})
  } as unknown as NissoApi
  render(<App />)
  await openBotsPage()
  expect(await screen.findByText('Something went wrong while displaying this.')).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Reload' })).toBeInTheDocument()
  // navigating away leaves the broken page behind
  await userEvent.click(screen.getByRole('button', { name: 'Home' }))
  expect(screen.queryByText('Something went wrong while displaying this.')).toBeNull()
  spy.mockRestore()
})
