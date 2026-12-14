import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { SessionListItem } from '../../shared/chat'
import type { NissoApi } from '../../shared/ipc'
import { mockChatApi, transcript } from '../chat/testApi'
import { PaneLinks } from '../artifacts/links'
import { Markdown } from '../ui/Markdown'
import { ChatScreen } from './ChatScreen'
import { setFirstMessage } from './firstMessage'

const row = (id: string): SessionListItem => ({ id, title: `Title ${id}`, preview: null, lastActive: Math.floor(Date.now() / 1000), source: 'desktop', profile: 'default' })

function mockApi(extra: Record<string, unknown> = {}) {
  const m = mockChatApi()
  Object.assign(m.api, { sessions: vi.fn(async () => [row('s1'), row('s2')]), ...extra })
  return m
}

beforeEach(() => {
  window.location.hash = ''
  ;(window as unknown as { __NISSO_MOBILE__?: boolean }).__NISSO_MOBILE__ = true
})
afterEach(() => {
  delete (window as unknown as { __NISSO_MOBILE__?: boolean }).__NISSO_MOBILE__
})

const created = { storedId: 's9', profile: 'default', title: null, rows: [], hasOlder: false, running: false, readOnly: false, pending: [] }

describe('ChatScreen', () => {
  it('lists the conversations of every bot by day; a tap goes to the conversation', async () => {
    const other: SessionListItem = { ...row('n1'), title: 'Blog', profile: 'nim', lastActive: 1 }
    mockApi({
      bots: vi.fn(async () => [{ name: 'default', displayName: 'Nisso', state: 'idle' }, { name: 'nim', displayName: 'Nim', state: 'idle' }]),
      sessions: vi.fn(async (q: { profile: string }) => (q.profile === 'nim' ? [other] : [row('s1'), row('s2')]))
    })
    render(<ChatScreen route={{ tab: 'chat' }} resumeKey={0} />)
    expect(screen.getByRole('heading', { name: 'All conversations' })).toBeInTheDocument()
    expect(await screen.findByText('Title s1')).toBeInTheDocument()
    fireEvent.click(await screen.findByText('Blog'))
    expect(window.location.hash).toBe('#/chat/nim/n1')
  })

  it('searches, and says when nothing matches', async () => {
    const sessions = vi.fn(async (q: { q?: string }) => (q.q ? [] : [row('s1')]))
    mockApi({ sessions })
    render(<ChatScreen route={{ tab: 'chat' }} resumeKey={0} />)
    await screen.findByText('Title s1')
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'invoice' } })
    expect(await screen.findByText('No matches.')).toBeInTheDocument()
    expect(sessions).toHaveBeenLastCalledWith(expect.objectContaining({ q: 'invoice', offset: 0 }))
  })

  it('onCreated replaces the hash of a new chat', async () => {
    const m = mockApi()
    m.api.chatCreate.mockResolvedValue(created as never)
    render(<ChatScreen route={{ tab: 'chat', profile: 'default' }} resumeKey={0} />)
    const input = await screen.findByPlaceholderText(/Write to Nisso/)
    fireEvent.change(input, { target: { value: 'hello' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(window.location.hash).toBe('#/chat/default/s9'))
  })

  it('a new chat can go to another bot until its first message', async () => {
    const m = mockApi({ bots: vi.fn(async () => [{ name: 'default', displayName: 'Nisso', state: 'idle' }, { name: 'nim', displayName: 'Nim', state: 'idle' }]) })
    m.api.chatCreate.mockReturnValue(new Promise(() => {}) as never)
    render(<ChatScreen route={{ tab: 'chat', profile: 'default' }} resumeKey={0} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Who gets the task: Nisso' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Nim' }))
    expect(window.location.hash).toBe('#/chat/nim/new')
    const input = screen.getByPlaceholderText(/Write to Nisso/)
    fireEvent.change(input, { target: { value: 'hello' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(screen.queryByRole('button', { name: /Who gets the task/ })).toBeNull())
  })

  it("Home's message is sent once; a view mounted after a reconnect only offers it as text", async () => {
    const m = mockApi()
    m.api.chatCreate.mockReturnValue(new Promise(() => {}) as never)
    setFirstMessage({ profile: 'default', text: 'write the report', send: true })
    const route = { tab: 'chat', profile: 'default' } as const
    const { rerender } = render(<ChatScreen route={route} resumeKey={0} />)
    await waitFor(() => expect(m.api.chatCreate).toHaveBeenCalledTimes(1))
    rerender(<ChatScreen route={route} resumeKey={1} />)
    await waitFor(() => expect(screen.getByPlaceholderText(/Write to Nisso/)).toHaveValue('write the report'))
    expect(m.api.chatCreate).toHaveBeenCalledTimes(1)
  })

  it('files and model sit behind the + button', async () => {
    mockApi()
    const { container } = render(<ChatScreen route={{ tab: 'chat', profile: 'default' }} resumeKey={0} />)
    const more = await screen.findByRole('button', { name: 'More options' })
    expect(container.querySelector('.composer')).toHaveAttribute('data-more', 'closed')
    fireEvent.click(more)
    expect(container.querySelector('.composer')).toHaveAttribute('data-more', 'open')
  })

  it('a changed resumeKey closes and reopens the session', async () => {
    const m = mockApi()
    const route = { tab: 'chat', profile: 'default', session: 's1' } as const
    const { rerender } = render(<ChatScreen route={route} resumeKey={0} />)
    await waitFor(() => expect(m.api.chatOpen).toHaveBeenCalledTimes(1))
    rerender(<ChatScreen route={route} resumeKey={1} />)
    await waitFor(() => expect(m.api.chatClose).toHaveBeenCalledWith('s1'))
    await waitFor(() => expect(m.api.chatOpen).toHaveBeenCalledTimes(2))
    expect(m.api.chatOpen).toHaveBeenLastCalledWith('s1', 'default')
    void transcript
  })
})

describe('links on mobile', () => {
  const view = (md: string) =>
    render(
      <PaneLinks>
        <Markdown>{md}</Markdown>
      </PaneLinks>
    )

  it('local links are disabled with "Only on the Mac" and do nothing', () => {
    const open = vi.fn(async () => {})
    window.nisso = { openExternal: open } as unknown as NissoApi
    view('[dev](http://localhost:3000) [file](/Users/x/a.md)')
    const a = screen.getByText('dev')
    expect(a).toHaveAttribute('title', 'Mac only')
    expect(a).toHaveAttribute('aria-disabled', 'true')
    fireEvent.click(a)
    fireEvent.click(screen.getByText('file'))
    expect(open).not.toHaveBeenCalled()
  })

  it('https links open externally', () => {
    const open = vi.fn(async () => {})
    window.nisso = { openExternal: open } as unknown as NissoApi
    view('[pl](https://example.com)')
    fireEvent.click(screen.getByText('pl'))
    expect(open).toHaveBeenCalledWith('https://example.com')
  })
})
