import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useState } from 'react'
import type { EdgeState } from '../../shared/edge'
import type { InboxItem } from '../../shared/inbox'
import { EdgeWindow } from './EdgeWindow'

const late: { created?: (id: string) => void } = {}

// What the small window does with a conversation is tested here, the conversation itself in chat/.
vi.mock('../chat/ChatView', () => ({
  ChatView: ({ storedId, profile, draft, onCreated }: { storedId: string | null; profile: string; draft?: string; onCreated?: (id: string) => void }) => {
    const [text, setText] = useState(draft ?? '')
    const [file, setFile] = useState(false)
    return (
      <div data-testid="chat" data-session={storedId ?? 'new'} data-profile={profile}>
        <textarea className="composer-input" aria-label="message" value={text} onChange={(e) => setText(e.target.value)} />
        {file && <span className="composer-chip">a.pdf</span>}
        <button type="button" onClick={() => setFile(true)}>attach</button>
        <button type="button" onClick={() => onCreated?.('made')}>send first</button>
        <button type="button" onClick={() => void (late.created = onCreated)}>send slowly</button>
      </div>
    )
  }
}))

const now = Math.floor(Date.now() / 1000)
const ask = (who: string, sessionId: string, at = now - 10): InboxItem =>
  ({ key: `chat:${sessionId}:1`, kind: 'chat-approval', title: 'Deploy', who, at, sessionId, requestId: `r-${sessionId}`, request: { method: 'approval', choices: ['once', 'deny'] } }) as InboxItem
const ember = { kind: 'bot', profile: 'ember' } as const
const nim = { kind: 'bot', profile: 'nim' } as const

function setup(open: EdgeState['open'], items: InboxItem[] = [], noBots = false) {
  const push: { state?: (s: EdgeState) => void; prefs?: (p: object) => void; inbox?: (i: InboxItem[]) => void } = {}
  const api = {
    bots: vi.fn(async () => [
      { name: 'ember', displayName: 'Ember', state: 'idle' },
      { name: 'nim', displayName: 'Nim', state: 'working' }
    ]),
    getAppPrefs: vi.fn(async () => ({ hiddenBots: [] })),
    onAppPrefs: vi.fn((cb: (p: object) => void) => ((push.prefs = cb), () => {})),
    inbox: vi.fn(async () => items),
    onInbox: vi.fn((cb: (i: InboxItem[]) => void) => ((push.inbox = cb), () => {})),
    botAvatar: vi.fn(async () => null),
    sessions: vi.fn(async ({ profile }: { profile: string }) => [{ id: `${profile}-last`, title: 'T', preview: null, lastActive: 5, source: 'gui', profile }]),
    chatRespond: vi.fn(async () => {}),
    edgeState: vi.fn(async () => ({ side: 'right', open })),
    onEdgeState: vi.fn((cb: (s: EdgeState) => void) => ((push.state = cb), () => {})),
    edgeToggle: vi.fn(async () => {}),
    edgeClose: vi.fn(async () => {}),
    edgeOpenInApp: vi.fn(async () => {})
  }
  if (noBots) api.bots.mockRejectedValue(new Error('x'))
  window.nisso = api as never
  render(<EdgeWindow />)
  return { api, push, show: (v: EdgeState['open']) => act(() => push.state!({ side: 'right', open: v })) }
}
const session = () => screen.getByTestId('chat').dataset.session

test('opens the last conversation, or the one where the bot waits', async () => {
  setup(ember)
  expect((await screen.findByTestId('chat')).dataset.session).toBe('ember-last')
  expect(screen.getByRole('heading', { name: 'Ember' })).toBeInTheDocument()
})

test('the bot waits in another conversation: that one opens', async () => {
  setup(ember, [ask('ember', 's9')])
  expect((await screen.findByTestId('chat')).dataset.session).toBe('s9')
})

test('a new question does not change the conversation that is being read; a line leads to it', async () => {
  const { api, push } = setup(ember)
  await screen.findByTestId('chat')
  act(() => push.inbox!([ask('ember', 's9')]))
  expect(session()).toBe('ember-last')
  fireEvent.click(screen.getByRole('button', { name: '1 more waiting for you' }))
  expect(api.edgeToggle).toHaveBeenCalledWith({ kind: 'inbox' })
})

test('a conversation that cannot be listed still lets the owner write', async () => {
  const { api } = setup(null)
  api.sessions.mockRejectedValue(new Error('x'))
  const s = api.onEdgeState.mock.calls[0][0]
  act(() => s({ side: 'right', open: ember }))
  expect((await screen.findByTestId('chat')).dataset.session).toBe('new')
})

test('new conversation, and opening the shown one in Nisso', async () => {
  const { api } = setup(ember)
  await screen.findByTestId('chat')
  fireEvent.click(screen.getByRole('button', { name: 'Open in Nisso' }))
  expect(api.edgeOpenInApp).toHaveBeenLastCalledWith({ kind: 'session', id: 'ember-last', profile: 'ember' })
  fireEvent.click(screen.getByRole('button', { name: 'New conversation' }))
  expect(session()).toBe('new')
  fireEvent.change(screen.getByLabelText('message'), { target: { value: 'kept' } })
  fireEvent.click(screen.getByText('send first'))
  expect(session()).toBe('made')
  expect(screen.getByLabelText('message')).toHaveValue('kept') // the same view goes on
  fireEvent.click(screen.getByRole('button', { name: 'Open in Nisso' }))
  expect(api.edgeOpenInApp).toHaveBeenLastCalledWith({ kind: 'session', id: 'made', profile: 'ember' })
})

test('X and Esc close it; Esc in an open menu closes only the menu', async () => {
  const { api } = setup(ember)
  await screen.findByTestId('chat')
  fireEvent.click(screen.getByRole('button', { name: 'Close' }))
  expect(api.edgeClose).toHaveBeenCalledTimes(1)
  fireEvent.keyDown(screen.getByLabelText('message'), { key: 'Escape' })
  expect(api.edgeClose).toHaveBeenCalledTimes(2)
  const menu = document.createElement('div')
  menu.setAttribute('role', 'menu')
  document.body.append(menu)
  fireEvent.keyDown(screen.getByLabelText('message'), { key: 'Escape' })
  menu.remove()
  expect(api.edgeClose).toHaveBeenCalledTimes(2)
})

test('what was typed is still there after closing, and after another bot', async () => {
  const { show } = setup(ember)
  await screen.findByTestId('chat')
  fireEvent.change(screen.getByLabelText('message'), { target: { value: 'half a mess' } })
  show(null)
  show(ember)
  expect(screen.getByLabelText('message')).toHaveValue('half a mess')
  show(nim)
  await waitFor(() => expect(screen.getByTestId('chat').dataset.profile).toBe('nim'))
  expect(screen.getByLabelText('message')).toHaveValue('')
  show({ kind: 'inbox' })
  expect(screen.queryByTestId('chat')).toBeNull()
  show(ember)
  await screen.findByTestId('chat')
  expect(screen.getByLabelText('message')).toHaveValue('half a mess')
  expect(session()).toBe('ember-last')
})

test('opened again, the bot’s new question comes first, unless a message is half written', async () => {
  const { show, push } = setup(ember)
  await screen.findByTestId('chat')
  show(null)
  act(() => push.inbox!([ask('ember', 's9')]))
  show(ember)
  await waitFor(() => expect(session()).toBe('s9'))
  fireEvent.change(screen.getByLabelText('message'), { target: { value: 'wait' } })
  show(null)
  act(() => push.inbox!([ask('ember', 's10')]))
  show(ember)
  expect(session()).toBe('s9')
})

test('a bot that is hidden or gone closes its chat', async () => {
  const { api, push } = setup(ember)
  await screen.findByTestId('chat')
  expect(api.edgeClose).not.toHaveBeenCalled()
  act(() => push.prefs!({ hiddenBots: ['ember'] }))
  expect(api.edgeClose).toHaveBeenCalledTimes(1)
})

test('Needs you: answered in place; what cannot be answered here opens in Nisso', async () => {
  const engine = { key: 'e', kind: 'engine', title: 'Engine stopped', who: 'default', at: now } as InboxItem
  const { api, push } = setup({ kind: 'inbox' }, [ask('ember', 's9'), engine])
  fireEvent.click(await screen.findByRole('button', { name: 'Once' }))
  await waitFor(() => expect(api.chatRespond).toHaveBeenCalledWith('r-s9', { choice: 'once' }))
  fireEvent.click(screen.getAllByRole('button', { name: 'Open in Nisso' }).at(-1)!)
  expect(api.edgeOpenInApp).toHaveBeenCalledWith({ kind: 'item', key: 'e' })
  act(() => push.inbox!([]))
  expect(screen.getByText('Nothing to do.')).toBeInTheDocument()
})

test('a conversation made late stays with the view that started it', async () => {
  setup(ember)
  await screen.findByTestId('chat')
  fireEvent.click(screen.getByRole('button', { name: 'New conversation' }))
  fireEvent.click(screen.getByText('send slowly'))
  fireEvent.click(screen.getByRole('button', { name: 'New conversation' }))
  act(() => late.created!('first'))
  expect(session()).toBe('new')
})

test('a new conversation takes the unsent text along', async () => {
  setup(ember)
  await screen.findByTestId('chat')
  fireEvent.change(screen.getByLabelText('message'), { target: { value: 'half a mess' } })
  fireEvent.click(screen.getByRole('button', { name: 'New conversation' }))
  expect(session()).toBe('new')
  expect(screen.getByLabelText('message')).toHaveValue('half a mess')
})

test('a login the bot needs is taken over in Nisso', async () => {
  const takeover = { key: 'tk', kind: 'takeover', title: 'Sign in', who: 'ember', at: now, sessionId: 's1' } as InboxItem
  const { api } = setup({ kind: 'inbox' }, [takeover])
  fireEvent.click((await screen.findAllByRole('button', { name: 'Open in Nisso' })).at(-1)!)
  expect(api.edgeOpenInApp).toHaveBeenCalledWith({ kind: 'item', key: 'tk' })
})

test('a bot made a moment ago is looked up before its chat is given up', async () => {
  const { api, show } = setup(null)
  await waitFor(() => expect(api.bots).toHaveBeenCalled())
  await act(async () => {})
  api.bots.mockResolvedValue([{ name: 'fresh', displayName: 'Fresh', state: 'idle' }])
  show({ kind: 'bot', profile: 'fresh' })
  expect(await screen.findByRole('heading', { name: 'Fresh' })).toBeInTheDocument()
  expect(api.edgeClose).not.toHaveBeenCalled()
})

test('without a list of bots the window can still be closed', async () => {
  const { api } = setup(ember, [], true)
  fireEvent.click(await screen.findByRole('button', { name: 'Close' }))
  expect(api.edgeClose).toHaveBeenCalled()
})

const later = (id: string, after = 60) => ({ id, title: 'T', preview: null, lastActive: Math.floor(Date.now() / 1000) + after, source: 'gui', profile: 'ember' })

test('opened again after the owner went on in another conversation: that one is shown', async () => {
  const { api, show } = setup(ember)
  await screen.findByTestId('chat')
  show(null)
  api.sessions.mockResolvedValue([later('elsewhere')])
  show(ember)
  await waitFor(() => expect(session()).toBe('elsewhere'))
})

test('opened again with nothing newer, or with something unsent: it stays where it was', async () => {
  const { api, show } = setup(ember)
  await screen.findByTestId('chat')
  fireEvent.click(screen.getByRole('button', { name: 'New conversation' }))
  show(null)
  show(ember)
  await act(async () => {})
  expect(session()).toBe('new') // the last one is older than the closing
  api.sessions.mockResolvedValue([later('elsewhere')])
  fireEvent.change(screen.getByLabelText('message'), { target: { value: 'half' } })
  show(null)
  show(ember)
  await act(async () => {})
  expect(session()).toBe('new')
})

test('a file that was not sent yet is kept like a half-written message', async () => {
  const { api, push, show } = setup(ember)
  await screen.findByTestId('chat')
  fireEvent.click(screen.getByText('attach'))
  show(null)
  act(() => push.inbox!([ask('ember', 's9')]))
  api.sessions.mockResolvedValue([later('elsewhere')])
  show(ember)
  await act(async () => {})
  expect(session()).toBe('ember-last')
  expect(screen.getByText('a.pdf')).toBeInTheDocument()
})
