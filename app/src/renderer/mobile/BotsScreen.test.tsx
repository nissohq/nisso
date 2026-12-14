import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { useEffect, useState } from 'react'
import type { SessionListItem } from '../../shared/chat'
import { mockChatApi } from '../chat/testApi'
import { BotsScreen } from './BotsScreen'
import { parseHash, type MobileRoute } from './routes'

const now = Math.floor(Date.now() / 1000)
const bots = [
  { name: 'default', displayName: 'Nisso', state: 'idle' as const },
  { name: 'nim', displayName: 'Nim', state: 'working' as const, task: 'Build in the article' }
]
const row = (id: string, title: string, source: string): SessionListItem => ({ id, title, preview: null, lastActive: now - 60, source, profile: 'nim' })

function mount() {
  const m = mockChatApi()
  const sessions = vi.fn(async (q: { profile?: string; automatic?: boolean }) =>
    q.profile === 'nim' ? (q.automatic ? [row('r1', 'Morning runs', 'cron')] : [row('n1', 'Blog template', 'gui')]) : []
  )
  Object.assign(m.api as object, {
    getConn: vi.fn(async () => ({ server: 'up', auth: 'signed-in' })),
    onConn: vi.fn(() => () => {}),
    inbox: vi.fn(async () => []),
    onInbox: vi.fn(() => () => {}),
    bots: vi.fn(async () => bots),
    sessions,
    adminSkills: vi.fn(async () => []),
    adminProfiles: vi.fn(async () => []),
    adminSoul: vi.fn(async () => ({ content: '# Nim', exists: true })),
    adminEnvKeys: vi.fn(async () => [])
  })
  return { ...m, sessions, api: m.api as typeof m.api & Record<string, ReturnType<typeof vi.fn>> }
}

beforeEach(() => {
  window.location.hash = ''
  ;(window as unknown as { __NISSO_MOBILE__?: boolean }).__NISSO_MOBILE__ = true
})
afterEach(() => {
  delete (window as unknown as { __NISSO_MOBILE__?: boolean }).__NISSO_MOBILE__
})

describe('BotsScreen', () => {
  it('lists who works and who is free, the main assistant too; a tap opens the bot page with three segments', async () => {
    mount()
    const onRoute = vi.fn()
    const { rerender } = render(<BotsScreen route={{ tab: 'bots' }} resumeKey={0} onRoute={onRoute} />)
    expect(await screen.findByText('Nim')).toBeInTheDocument()
    const group = (name: string) => screen.getByRole('heading', { name }).nextElementSibling as HTMLElement
    expect(within(group('Working now')).getByText('Nim')).toBeInTheDocument()
    expect(within(group('Free')).getByText('Nisso')).toBeInTheDocument()
    fireEvent.click(screen.getByText('Nim'))
    expect(onRoute).toHaveBeenCalledWith({ tab: 'bots', bot: 'nim' })
    rerender(<BotsScreen route={{ tab: 'bots', bot: 'nim' }} resumeKey={0} onRoute={onRoute} />)
    expect(await screen.findByRole('heading', { name: 'Nim' })).toBeInTheDocument()
    expect(screen.getByText('Build in the article')).toBeInTheDocument()
    for (const n of ['Conversation', 'Runs', 'Settings']) expect(screen.getByRole('tab', { name: n })).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: 'Conversation' })).toHaveAttribute('aria-selected', 'true')
    expect(await screen.findByText('Blog template')).toBeInTheDocument()
  })

  it('Runs lists automatic runs; a row tap sets the run hash; + starts a new chat', async () => {
    const m = mount()
    render(<BotsScreen route={{ tab: 'bots', bot: 'nim', view: 'runs' }} resumeKey={0} />)
    fireEvent.click(await screen.findByText('Morning runs'))
    expect(m.sessions).toHaveBeenCalledWith(expect.objectContaining({ profile: 'nim', automatic: true }))
    expect(window.location.hash).toBe('#/bots/nim/runs/r1')
    expect(screen.queryByRole('button', { name: 'New conversation' })).toBeNull()
  })

  it('+ on Conversation pushes chat/new', async () => {
    mount()
    render(<BotsScreen route={{ tab: 'bots', bot: 'nim' }} resumeKey={0} />)
    fireEvent.click(await screen.findByRole('button', { name: 'New conversation' }))
    expect(window.location.hash).toBe('#/bots/nim/chat/new')
  })

  it('a hash with a session renders the conversation for that id', async () => {
    const m = mount()
    render(<BotsScreen route={{ tab: 'bots', bot: 'nim', view: 'chat', session: 'n1' }} resumeKey={0} />)
    await waitFor(() => expect(m.api.chatOpen).toHaveBeenCalledWith('n1', 'nim'))
  })

  it('a new chat adopts the created id in the hash', async () => {
    const m = mount()
    m.api.chatCreate.mockResolvedValue({ storedId: 's9', profile: 'nim', title: null, rows: [], hasOlder: false, running: false, readOnly: false, pending: [] } as never)
    render(<BotsScreen route={{ tab: 'bots', bot: 'nim', view: 'chat', session: 'new' }} resumeKey={0} />)
    const input = await screen.findByPlaceholderText(/Write/)
    fireEvent.change(input, { target: { value: 'hello' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(window.location.hash).toBe('#/bots/nim/chat/s9'))
  })

  it('settings is a list of sections; one opens full screen with the bot\'s own data', async () => {
    const m = mount()
    const { rerender } = render(<BotsScreen route={{ tab: 'bots', bot: 'nim', view: 'settings' }} resumeKey={0} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Personality' }))
    expect(window.location.hash).toBe('#/bots/nim/settings/personality')
    expect(m.api.adminSoul).not.toHaveBeenCalled()
    rerender(<BotsScreen route={{ tab: 'bots', bot: 'nim', view: 'settings', section: 'personality' }} resumeKey={0} />)
    await waitFor(() => expect(m.api.adminSoul).toHaveBeenCalledWith('nim'))
    expect(document.querySelector('.m-bar-title')).toHaveTextContent('Personality')
    expect(screen.queryByRole('tab', { name: 'Conversation' })).toBeNull()
  })

  it('an unknown settings section shows the list', async () => {
    mount()
    render(<BotsScreen route={{ tab: 'bots', bot: 'nim', view: 'settings', section: 'nope' }} resumeKey={0} />)
    expect(await screen.findByRole('button', { name: 'Personality' })).toBeInTheDocument()
  })

  it("the main assistant has no settings here: they are the app's own", async () => {
    mount()
    render(<BotsScreen route={{ tab: 'bots', bot: 'default', view: 'settings' }} resumeKey={0} />)
    expect(await screen.findByRole('tab', { name: 'Conversation' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.queryByRole('tab', { name: 'Settings' })).toBeNull()
  })

  it('an unknown bot shows Unavailable. with a back button', async () => {
    mount()
    const onBack = vi.fn()
    render(<BotsScreen route={{ tab: 'bots', bot: 'missing' }} resumeKey={0} onBack={onBack} />)
    expect(await screen.findByText('Unavailable.')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Team' }))
    expect(onBack).toHaveBeenCalledWith({ tab: 'bots' })
  })

  describe('conversation back (in-app and history agree)', () => {
    /** The phone wiring: the hash drives the route, the default navigation helpers move it. */
    function Harness() {
      const [hash, setHash] = useState(window.location.hash)
      useEffect(() => {
        const on = () => setHash(window.location.hash)
        window.addEventListener('hashchange', on)
        return () => window.removeEventListener('hashchange', on)
      }, [])
      return <BotsScreen route={parseHash(hash) as Extract<MobileRoute, { tab: 'bots' }>} resumeKey={0} />
    }

    it.each([
      ['#/bots/nim/chat', 'Blog template', '#/bots/nim/chat/n1'],
      ['#/bots/nim', 'Blog template', '#/bots/nim/chat/n1'],
      ['#/bots/nim/runs', 'Morning runs', '#/bots/nim/runs/r1']
    ])('from %s, the in-app back pops the conversation entry', async (start, row, conv) => {
      mount()
      window.location.hash = start
      render(<Harness />)
      fireEvent.click(await screen.findByText(row))
      await waitFor(() => expect(window.location.hash).toBe(conv))
      fireEvent.click(await screen.findByRole('button', { name: /Nim/ }))
      await waitFor(() => expect(window.location.hash).toBe(start))
      // It popped rather than pushed: forward returns to the conversation, as after a history back.
      act(() => window.history.forward())
      await waitFor(() => expect(window.location.hash).toBe(conv))
    })

    it('after a reload on a conversation hash, the in-app back replaces it with the segment list', async () => {
      mount()
      window.location.hash = '#/bots/nim/runs/r1'
      window.history.replaceState(null, '')
      render(<Harness />)
      fireEvent.click(await screen.findByRole('button', { name: /Nim/ }))
      await waitFor(() => expect(window.location.hash).toBe('#/bots/nim/runs'))
    })
  })
})
