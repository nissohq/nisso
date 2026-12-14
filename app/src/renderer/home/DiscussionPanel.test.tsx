import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { NissoApi } from '../../shared/ipc'
import { PaneHostProvider } from '../shell/PaneHost'
import { DiscussionPanel } from './DiscussionPanel'

vi.mock('../chat/ChatView', () => ({
  ChatView: (p: { storedId: string | null; profile: string; embedded?: boolean }) => (
    <div data-testid="chatview" data-sid={p.storedId ?? ''} data-profile={p.profile} data-embedded={String(!!p.embedded)} />
  )
}))

function mock(inboxDiscussion: NissoApi['inboxDiscussion']) {
  window.nisso = { inboxDiscussion } as unknown as NissoApi
}

const nameOf = (p: string) => (p === 'alfa' ? 'Alfa' : p)

test('opens the discussion once and embeds the returned session', async () => {
  const fn = vi.fn(async () => ({ storedId: 's1', profile: 'alfa' }))
  mock(fn)
  render(<DiscussionPanel itemKey="kanban:main:t1" title="Report" nameOf={nameOf} onClose={() => {}} />)
  const view = await screen.findByTestId('chatview')
  expect(view).toHaveAttribute('data-sid', 's1')
  expect(view).toHaveAttribute('data-profile', 'alfa')
  expect(view).toHaveAttribute('data-embedded', 'true')
  expect(screen.getByRole('heading', { name: 'Discussion – Alfa' })).toBeInTheDocument()
  expect(fn).toHaveBeenCalledTimes(1)
  expect(fn).toHaveBeenCalledWith('kanban:main:t1')
})

test('In its own tab opens a chat pane tab with that session', async () => {
  mock(vi.fn(async () => ({ storedId: 's1', profile: 'alfa' })))
  const open = vi.fn()
  render(
    <PaneHostProvider value={{ openItem: vi.fn(), openTask: vi.fn(), open, close: vi.fn(), selectedKey: null }}>
      <DiscussionPanel itemKey="kanban:main:t1" title="Report" nameOf={nameOf} onClose={() => {}} />
    </PaneHostProvider>
  )
  await userEvent.click(await screen.findByRole('button', { name: 'In its own tab' }))
  expect(open).toHaveBeenCalledWith({ kind: 'chat', sessionId: 's1', profile: 'alfa', title: 'Discussing: Report' })
})

test('an error shows the translated text and Retry retries', async () => {
  const fn = vi
    .fn<NissoApi['inboxDiscussion']>()
    .mockRejectedValueOnce(new Error('The engine is unreachable.'))
    .mockResolvedValueOnce({ storedId: 's2', profile: 'alfa' })
  mock(fn)
  render(<DiscussionPanel itemKey="kanban:main:t1" title="Report" nameOf={nameOf} onClose={() => {}} />)
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not open the discussion: The engine is unreachable.')
  expect(screen.queryByTestId('chatview')).toBeNull()
  await userEvent.click(screen.getByRole('button', { name: 'Retry' }))
  expect(await screen.findByTestId('chatview')).toHaveAttribute('data-sid', 's2')
  expect(fn).toHaveBeenCalledTimes(2)
})

test('Close closes the panel', async () => {
  mock(vi.fn(async () => ({ storedId: 's1', profile: 'alfa' })))
  const onClose = vi.fn()
  render(<DiscussionPanel itemKey="kanban:main:t1" title="Report" nameOf={nameOf} onClose={onClose} />)
  await screen.findByTestId('chatview')
  await userEvent.click(screen.getByRole('button', { name: 'Close' }))
  expect(onClose).toHaveBeenCalled()
})
