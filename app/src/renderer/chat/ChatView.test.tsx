import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { OpenedSession } from '../../shared/chat'
import { PaneHostProvider } from '../shell/PaneHost'
import { ChatView } from './ChatView'
import { mockChatApi, opened } from './testApi'
import { SAID } from '../../shared/chat'
import { questionText } from '../../shared/question-note.fixture'
import { useChatSession } from './useChatSession'
import { IDENTITY } from '../../shared/identity'

async function openView(open: Partial<OpenedSession> = {}) {
  const m = mockChatApi(open)
  const view = render(<ChatView storedId="s1" profile="default" />)
  await waitFor(() => expect(m.api.chatOpen).toHaveBeenCalledWith('s1', 'default'))
  return { ...m, view }
}

test('renders transcript messages and tool card collapsed with summary', async () => {
  await openView()
  expect(await screen.findByText('Sum up the report!')).toBeInTheDocument()
  expect(screen.getByText('in short')).toBeInTheDocument() // markdown bold
  // The work of the turn is one closed block under the answer.
  expect(screen.queryByRole('button', { name: /Thinking/ })).toBeNull()
  await userEvent.click(screen.getByRole('button', { name: /1 step/ }))
  // Reasoning: collapsed block titled Thinking.
  const thinking = screen.getByRole('button', { name: /Thinking/ })
  expect(thinking).toHaveAttribute('aria-expanded', 'false')
  expect(screen.queryByText('I have to open the report file.')).toBeNull()
  // Tool card: collapsed, name + context line, no result.
  const card = screen.getByRole('button', { name: /read_file/ })
  expect(card).toHaveAttribute('aria-expanded', 'false')
  expect(within(card).getByText('~/report-w47.md')).toBeInTheDocument()
  expect(screen.queryByText('REPORT-CONTENT')).toBeNull()
  await userEvent.click(card)
  expect(card).toHaveAttribute('aria-expanded', 'true')
  expect(screen.getByText('REPORT-CONTENT')).toBeInTheDocument()
  await userEvent.click(thinking)
  expect(screen.getByText('I have to open the report file.')).toBeInTheDocument()
})

test('sending calls chatSubmit and shows streaming text from onChatEvent', async () => {
  const m = await openView()
  await screen.findByText('Sum up the report!')
  const input = screen.getByPlaceholderText('Write to Nisso… (↵ send · ⇧↵ new line · ⌘⇧M switch model)')
  await userEvent.type(input, 'How are things?{Enter}')
  await waitFor(() => expect(m.api.chatSubmit).toHaveBeenCalledWith('s1', 'How are things?'))
  expect(await screen.findByText('How are things?')).toBeInTheDocument()
  m.emit('message.start')
  m.emit('message.delta', { text: 'Hello, ' })
  m.emit('message.delta', { text: 'all is well.' })
  expect(await screen.findByText('Hello, all is well.')).toBeInTheDocument()
  m.emit('tool.start', { tool_id: 't9', name: 'terminal', args: { command: 'ls' } })
  m.emit('tool.complete', { tool_id: 't9', name: 'terminal', result: 'ok', summary: 'Folder listed', duration_s: 1.25, is_error: true })
  await userEvent.click(await screen.findByRole('button', { name: /Working/ }))
  const card = await screen.findByRole('button', { name: /terminal/ })
  expect(within(card).getByText('Folder listed')).toBeInTheDocument()
  expect(within(card).getByText('1.3 s')).toBeInTheDocument()
  expect(card.closest('.tool-card')).toHaveClass('is-error')
  m.emit('message.complete', { text: 'Hello, all is well.', status: 'complete' })
  expect(await screen.findByRole('button', { name: 'Send' })).toBeInTheDocument()
})

test('shift+enter inserts a newline instead of sending', async () => {
  const m = await openView()
  const input = await screen.findByPlaceholderText('Write to Nisso… (↵ send · ⇧↵ new line · ⌘⇧M switch model)')
  await userEvent.type(input, 'first{Shift>}{Enter}{/Shift}second')
  expect(m.api.chatSubmit).not.toHaveBeenCalled()
  expect(input).toHaveValue('first\nsecond')
})

test('placeholder shows keyboard hints', () => {
  mockChatApi()
  render(<ChatView storedId={null} profile="default" />)
  const ph = screen.getByRole('textbox').getAttribute('placeholder') ?? ''
  expect(ph).toContain('↵ send')
  expect(ph).toContain('⇧↵ new line')
  expect(ph).toContain('⌘⇧M switch model')
})

test('Stop calls chatInterrupt while running', async () => {
  const m = await openView()
  await userEvent.type(await screen.findByPlaceholderText('Write to Nisso… (↵ send · ⇧↵ new line · ⌘⇧M switch model)'), 'Dolgozz{Enter}')
  m.emit('message.start')
  const stop = await screen.findByRole('button', { name: 'Stop' })
  expect(screen.queryByRole('button', { name: 'Send' })).toBeNull()
  await userEvent.click(stop)
  expect(m.api.chatInterrupt).toHaveBeenCalledWith('s1')
})

test('Enter while running sends the text into the running turn (chatSteer), not a new prompt', async () => {
  const m = await openView()
  const input = await screen.findByPlaceholderText('Write to Nisso… (↵ send · ⇧↵ new line · ⌘⇧M switch model)')
  await userEvent.type(input, 'Dolgozz{Enter}')
  m.emit('message.start')
  await screen.findByRole('button', { name: 'Stop' })
  await userEvent.type(input, 'rather briefly')
  expect(screen.getByRole('button', { name: 'Send to the running answer' })).toBeInTheDocument()
  await userEvent.type(input, '{Enter}')
  await waitFor(() => expect(m.api.chatSteer).toHaveBeenCalledWith('s1', 'rather briefly'))
  expect(m.api.chatSubmit).toHaveBeenCalledTimes(1)
  expect(await screen.findByText('rather briefly')).toBeInTheDocument()
  expect(input).toHaveValue('')
  expect(screen.getByRole('button', { name: 'Stop' })).toBeInTheDocument()
})

test('a steer the server rejects (turn just ended) goes out as a normal prompt', async () => {
  const m = await openView()
  const input = await screen.findByPlaceholderText('Write to Nisso… (↵ send · ⇧↵ new line · ⌘⇧M switch model)')
  await userEvent.type(input, 'Dolgozz{Enter}')
  m.emit('message.start')
  m.api.chatSteer.mockImplementationOnce(async () => ({ status: 'rejected' }))
  await userEvent.type(input, 'one more{Enter}')
  await waitFor(() => expect(m.api.chatSubmit).toHaveBeenLastCalledWith('s1', 'one more'))
  expect(screen.getAllByText('one more')).toHaveLength(1)
})

test('read-only elsewhere shows notice instead of composer', async () => {
  await openView({ readOnly: 'elsewhere' })
  expect(await screen.findByText('This session is running elsewhere now (e.g. the CLI); read-only.')).toBeInTheDocument()
  expect(screen.queryByRole('textbox')).toBeNull()
})

test('a readonly event and a readonly submit both switch to the notice; automatic runs say so', async () => {
  const m = await openView()
  await screen.findByPlaceholderText('Write to Nisso… (↵ send · ⇧↵ new line · ⌘⇧M switch model)')
  m.emit('readonly', { readOnly: 'elsewhere' })
  expect(await screen.findByText('This session is running elsewhere now (e.g. the CLI); read-only.')).toBeInTheDocument()
  m.view.unmount()

  const m2 = mockChatApi()
  m2.api.chatSubmit.mockResolvedValueOnce({ status: 'readonly' })
  render(<ChatView storedId="s1" profile="default" />)
  await userEvent.type(await screen.findByPlaceholderText('Write to Nisso… (↵ send · ⇧↵ new line · ⌘⇧M switch model)'), 'Hello{Enter}')
  expect(await screen.findByText('This session is running elsewhere now (e.g. the CLI); read-only.')).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull()
})

test('automatic run transcript is read-only', async () => {
  await openView({ readOnly: 'automatic' })
  expect(await screen.findByText('Transcript of an automatic run – read-only.')).toBeInTheDocument()
  expect(screen.queryByRole('textbox')).toBeNull()
})

test("a guest's conversation is read-only", async () => {
  await openView({ readOnly: 'guest' })
  expect(await screen.findByText("This is the guest's conversation; you can only read it.")).toBeInTheDocument()
  expect(screen.queryByRole('textbox')).toBeNull()
})

test('new conversation creates then submits and calls onCreated', async () => {
  const m = mockChatApi()
  const onCreated = vi.fn()
  render(<ChatView storedId={null} profile="nim" displayName="Nim" onCreated={onCreated} />)
  expect(m.api.chatOpen).not.toHaveBeenCalled()
  await userEvent.type(await screen.findByPlaceholderText('Write to Nim… (↵ send · ⇧↵ new line · ⌘⇧M switch model)'), "Let's start{Enter}")
  await waitFor(() => expect(onCreated).toHaveBeenCalledWith('new1'))
  expect(m.api.chatCreate).toHaveBeenCalledWith('nim', undefined, undefined)
  expect(m.api.chatSubmit).toHaveBeenCalledWith('new1', "Let's start")
  expect(m.api.chatCreate.mock.invocationCallOrder[0]).toBeLessThan(m.api.chatSubmit.mock.invocationCallOrder[0])
  expect(m.api.chatSubmit.mock.invocationCallOrder[0]).toBeLessThan(onCreated.mock.invocationCallOrder[0])
  // Events of the new session reach the view.
  m.emit('message.delta', { text: 'All right.' }, 'new1')
  expect(await screen.findByText('All right.')).toBeInTheDocument()
})

test('a parent that adopts the created id does not reopen the session', async () => {
  const m = mockChatApi()
  const { rerender } = render(<ChatView storedId={null} profile="default" onCreated={(id) => rerender(<ChatView storedId={id} profile="default" />)} />)
  await userEvent.type(await screen.findByPlaceholderText('Write to Nisso… (↵ send · ⇧↵ new line · ⌘⇧M switch model)'), 'Hello{Enter}')
  await waitFor(() => expect(m.api.chatSubmit).toHaveBeenCalled())
  m.emit('message.delta', { text: 'Here I am.' }, 'new1')
  expect(await screen.findByText('Here I am.')).toBeInTheDocument()
  expect(m.api.chatOpen).not.toHaveBeenCalled()
  expect(m.api.chatClose).not.toHaveBeenCalled()
})

test('subscribes before chatOpen and applies events buffered while opening', async () => {
  const m = mockChatApi()
  let resolve!: (o: OpenedSession) => void
  m.api.chatOpen.mockImplementationOnce(() => new Promise<OpenedSession>((r) => (resolve = r)))
  render(<ChatView storedId="s1" profile="default" />)
  await waitFor(() => expect(m.api.chatOpen).toHaveBeenCalled())
  expect(m.api.onChatEvent.mock.invocationCallOrder[0]).toBeLessThan(m.api.chatOpen.mock.invocationCallOrder[0])
  expect(m.api.onChatRequest.mock.invocationCallOrder[0]).toBeLessThan(m.api.chatOpen.mock.invocationCallOrder[0])
  m.emit('message.start')
  m.emit('message.delta', { text: 'Arrived meanwhile.' })
  await act(async () => resolve(opened('s1', { running: true, rows: [{ id: 1, role: 'user', content: 'Before', tool_calls: null, tool_name: null, tool_call_id: null, timestamp: 1 }] })))
  expect(await screen.findByText('Before')).toBeInTheDocument()
  expect(screen.getByText('Arrived meanwhile.')).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Stop' })).toBeInTheDocument()
})

test('resync reloads the transcript; session.title updates the title', async () => {
  const m = await openView()
  await screen.findByText('Sum up the report!')
  m.api.chatOpen.mockResolvedValueOnce(opened('s1', { rows: [{ id: 9, role: 'user', content: 'Reloaded', tool_calls: null, tool_name: null, tool_call_id: null, timestamp: 1 }] }))
  m.emit('resync', { lastSeq: 3 })
  expect(await screen.findByText('Reloaded')).toBeInTheDocument()
  expect(m.api.chatOpen).toHaveBeenCalledTimes(2)
  m.emit('session.title', { title: 'New title' })
  expect(await screen.findByText('New title')).toBeInTheDocument()
})

test('closes on unmount and on storedId change; ignores events of other sessions', async () => {
  const m = await openView()
  await screen.findByText('Sum up the report!')
  m.emit('message.delta', { text: 'Stranger' }, 'other')
  expect(screen.queryByText('Stranger')).toBeNull()
  m.view.rerender(<ChatView storedId="s2" profile="default" />)
  await waitFor(() => expect(m.api.chatClose).toHaveBeenCalledWith('s1'))
  await waitFor(() => expect(m.api.chatOpen).toHaveBeenCalledWith('s2', 'default'))
  m.view.unmount()
  expect(m.api.chatClose).toHaveBeenCalledWith('s2')
})

test('connection status line; reopens when live returns after off', async () => {
  const m = await openView()
  await screen.findByText('Sum up the report!')
  expect(screen.queryByText('Connecting…')).toBeNull()
  m.status('reconnecting')
  expect(await screen.findByText('Connecting…')).toBeInTheDocument()
  m.status('off')
  m.status('connecting')
  m.status('live')
  await waitFor(() => expect(m.api.chatOpen).toHaveBeenCalledTimes(2))
  // live -> reconnecting -> live is not a sign-out: no reopen
  m.status('reconnecting')
  m.status('live')
  await new Promise((r) => setTimeout(r, 20))
  expect(m.api.chatOpen).toHaveBeenCalledTimes(2)
  expect(screen.queryByText('Connecting…')).toBeNull()
  m.status('unsupported')
  expect(await screen.findByText('Unsupported engine connection')).toBeInTheDocument()
})

test('a conversation that could not be opened while the engine was starting opens once it is live', async () => {
  const m = mockChatApi()
  m.api.chatOpen.mockRejectedValueOnce(new Error('not up yet'))
  render(<ChatView storedId="s1" profile="default" />)
  expect(await screen.findByText(/not up yet/)).toBeInTheDocument()
  m.status('live')
  expect(await screen.findByText('Sum up the report!')).toBeInTheDocument()
  expect(screen.queryByText(/not up yet/)).toBeNull()
  // Opened: the next reconnect leaves it alone.
  m.status('reconnecting')
  m.status('live')
  await new Promise((r) => setTimeout(r, 20))
  expect(m.api.chatOpen).toHaveBeenCalledTimes(2)
})

test('Load earlier messages loads older rows before the transcript', async () => {
  const m = await openView({ hasOlder: true })
  m.api.chatOlder.mockResolvedValueOnce({ rows: [{ id: 0, role: 'user', content: 'The oldest', tool_calls: null, tool_name: null, tool_call_id: null, timestamp: 1 }], hasOlder: false })
  await userEvent.click(await screen.findByRole('button', { name: 'Load earlier messages' }))
  expect(await screen.findByText('The oldest')).toBeInTheDocument()
  expect(m.api.chatOlder).toHaveBeenCalledWith('s1', 4)
  expect(screen.queryByRole('button', { name: 'Load earlier messages' })).toBeNull()
})

const row = (id: number, role: string, content: string) => ({ id, role, content, tool_calls: null, tool_name: null, tool_call_id: null, timestamp: id })

test('older page overlapping rows already loaded (live turn after open) adds no duplicates', async () => {
  const m = mockChatApi({ hasOlder: true })
  const { result } = renderHook(() => useChatSession('s1', 'default'))
  await waitFor(() => expect(result.current.messages).toHaveLength(2))
  // A live turn persists new rows: the server's newest-first window shifts by two.
  await act(() => result.current.send('New question'))
  m.emit('message.complete', { text: 'New answer.', status: 'complete' })
  m.api.chatOlder.mockResolvedValueOnce({ rows: [row(0, 'user', 'The oldest'), row(1, 'user', 'Sum up the report!')], hasOlder: true })
  await act(() => result.current.loadOlder())
  expect(result.current.messages.map((x) => x.id)).toEqual(['row:0', 'row:1', 'row:2', expect.stringMatching(/^local:user/), expect.stringMatching(/^local:asst/)])
  expect(m.api.chatOlder).toHaveBeenLastCalledWith('s1', 4)
  m.api.chatOlder.mockResolvedValueOnce({ rows: [], hasOlder: false })
  await act(() => result.current.loadOlder())
  expect(m.api.chatOlder).toHaveBeenLastCalledWith('s1', 6) // raw rows, overlap included
})

test('loading older twice quickly sends one request; the button is disabled meanwhile', async () => {
  const m = await openView({ hasOlder: true })
  let resolve!: (v: { rows: any[]; hasOlder: boolean }) => void
  m.api.chatOlder.mockImplementationOnce(() => new Promise((r) => (resolve = r)))
  const btn = await screen.findByRole('button', { name: 'Load earlier messages' })
  await userEvent.click(btn)
  await userEvent.click(btn)
  expect(m.api.chatOlder).toHaveBeenCalledTimes(1)
  expect(btn).toBeDisabled()
  await act(async () => resolve({ rows: [row(0, 'user', 'The oldest')], hasOlder: true }))
  expect(await screen.findByText('The oldest')).toBeInTheDocument()
  expect(btn).toBeEnabled()
})

test('an older page resolving after a session switch is dropped', async () => {
  const m = await openView({ hasOlder: true })
  let resolve!: (v: { rows: any[]; hasOlder: boolean }) => void
  m.api.chatOlder.mockImplementationOnce(() => new Promise((r) => (resolve = r)))
  await userEvent.click(await screen.findByRole('button', { name: 'Load earlier messages' }))
  m.api.chatOpen.mockResolvedValueOnce(opened('s2', { rows: [row(1, 'user', 'Other session')], hasOlder: true }))
  m.view.rerender(<ChatView storedId="s2" profile="default" />)
  expect(await screen.findByText('Other session')).toBeInTheDocument()
  await act(async () => resolve({ rows: [row(0, 'user', 'The oldest')], hasOlder: false }))
  expect(screen.queryByText('The oldest')).toBeNull()
  expect(screen.getByRole('button', { name: 'Load earlier messages' })).toBeEnabled()
})

test('a turn that finished while chatOpen was in flight is not rendered twice', async () => {
  const m = mockChatApi()
  let resolve!: (o: OpenedSession) => void
  m.api.chatOpen.mockImplementationOnce(() => new Promise<OpenedSession>((r) => (resolve = r)))
  render(<ChatView storedId="s1" profile="default" />)
  await waitFor(() => expect(m.api.chatOpen).toHaveBeenCalled())
  m.emit('message.start')
  m.emit('message.delta', { text: 'Finished answer.' })
  m.emit('tool.start', { tool_id: 't1', name: 'terminal', args: { command: 'ls' } })
  m.emit('message.complete', { text: 'Finished answer.', status: 'complete' })
  m.emit('session.title', { title: 'Fresh title' })
  await act(async () => resolve(opened('s1', { running: false, rows: [row(1, 'user', 'Question'), row(2, 'assistant', 'Finished answer.')] })))
  expect(await screen.findByText('Fresh title')).toBeInTheDocument()
  expect(screen.getAllByText('Finished answer.')).toHaveLength(1)
  expect(screen.queryByRole('button', { name: /terminal/ })).toBeNull()
})

test('sending is disabled while the session loads', async () => {
  const m = mockChatApi()
  let resolve!: (o: OpenedSession) => void
  m.api.chatOpen.mockImplementationOnce(() => new Promise<OpenedSession>((r) => (resolve = r)))
  render(<ChatView storedId="s1" profile="default" />)
  const input = await screen.findByRole('textbox', { name: 'Write to Nisso… (↵ send · ⇧↵ new line · ⌘⇧M switch model)' })
  await userEvent.type(input, 'Korai{Enter}')
  expect(m.api.chatSubmit).not.toHaveBeenCalled()
  expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled()
  await act(async () => resolve(opened('s1')))
  await userEvent.type(input, '{Enter}')
  await waitFor(() => expect(m.api.chatSubmit).toHaveBeenCalledWith('s1', 'Korai'))
})

test('typing dots and running tool spinner are status regions', async () => {
  const m = await openView()
  await userEvent.type(await screen.findByPlaceholderText('Write to Nisso… (↵ send · ⇧↵ new line · ⌘⇧M switch model)'), 'Hello{Enter}')
  expect(await screen.findByRole('status', { name: 'Answering' })).toBeInTheDocument()
  m.emit('tool.start', { tool_id: 't1', name: 'terminal', args: { command: 'ls' } })
  await userEvent.click(await screen.findByRole('button', { name: /Working/ }))
  expect(await screen.findByRole('status', { name: 'Running' })).toBeInTheDocument()
})

test('a prompt forwarded to the gateway queue drops the empty reply and says so', async () => {
  const m = await openView()
  m.api.chatSubmit.mockImplementationOnce(async () => {
    m.emit('forwarded', {})
    return { status: 'queued' }
  })
  await userEvent.type(await screen.findByPlaceholderText('Write to Nisso… (↵ send · ⇧↵ new line · ⌘⇧M switch model)'), 'Queue it{Enter}')
  expect(await screen.findByText("The message went into the gateway's queue; the answer runs there.")).toBeInTheDocument()
  expect(screen.getByText('Queue it')).toBeInTheDocument()
  expect(screen.queryByRole('status', { name: 'Answering' })).toBeNull()
  expect(screen.getByRole('button', { name: 'Send' })).toBeInTheDocument()
})

test('a queued (not forwarded) prompt keeps the reply pending: the stream comes later', async () => {
  const m = await openView()
  m.api.chatSubmit.mockImplementationOnce(async () => ({ status: 'queued' }))
  await userEvent.type(await screen.findByPlaceholderText('Write to Nisso… (↵ send · ⇧↵ new line · ⌘⇧M switch model)'), 'Later{Enter}')
  await waitFor(() => expect(m.api.chatSubmit).toHaveBeenCalled())
  expect(await screen.findByRole('status', { name: 'Answering' })).toBeInTheDocument()
  m.emit('message.delta', { text: 'Coming now.' })
  expect(await screen.findByText('Coming now.')).toBeInTheDocument()
})

test('an interrupt that interrupted nothing clears the empty pending reply', async () => {
  const m = await openView()
  m.api.chatInterrupt.mockImplementationOnce(async () => ({ status: 'not_interrupted' }))
  await userEvent.type(await screen.findByPlaceholderText('Write to Nisso… (↵ send · ⇧↵ new line · ⌘⇧M switch model)'), 'Dolgozz{Enter}')
  await userEvent.click(await screen.findByRole('button', { name: 'Stop' }))
  expect(m.api.chatInterrupt).toHaveBeenCalledWith('s1')
  expect(await screen.findByRole('button', { name: 'Send' })).toBeInTheDocument()
  expect(screen.queryByRole('status', { name: 'Answering' })).toBeNull()
})

test('create uses getCreateModel result', async () => {
  const m = mockChatApi()
  const { result } = renderHook(() => useChatSession(null, 'default', { getCreateModel: () => 'm2' }))
  await act(() => result.current.send('Hello'))
  expect(m.api.chatCreate).toHaveBeenCalledWith('default', undefined, 'm2')
})

test('pending new-conversation model does not leak after switching conversations', async () => {
  const m = mockChatApi()
  Object.assign(m.api, {
    adminModelInfo: vi.fn(async () => ({ model: 'a', provider: 'p', effectiveContextLength: 1000, capabilities: {} })),
    adminModelOptions: vi.fn(async () => ({ model: 'a', provider: 'p', providers: [{ slug: 'p', name: 'P', isCurrent: true, models: ['a', 'b'] }] })),
    adminSetModel: vi.fn(async () => ({ ok: true }))
  })
  const { rerender } = render(<ChatView storedId={null} profile="nim" displayName="Nim" />)
  await userEvent.click(await screen.findByRole('combobox', { name: /^Model: a · Nim/ }))
  await userEvent.click(await screen.findByRole('option', { name: 'b' }))
  rerender(<ChatView storedId="s1" profile="nim" displayName="Nim" />)
  await screen.findByText('Sum up the report!')
  rerender(<ChatView storedId={null} profile="nim" displayName="Nim" />)
  await userEvent.type(await screen.findByPlaceholderText('Write to Nim… (↵ send · ⇧↵ new line · ⌘⇧M switch model)'), "Let's start{Enter}")
  await waitFor(() => expect(m.api.chatCreate).toHaveBeenCalled())
  expect(m.api.chatCreate).toHaveBeenCalledWith('nim', undefined, undefined)
})

test('model select shows the default again after switching conversations', async () => {
  const m = mockChatApi()
  Object.assign(m.api, {
    adminModelInfo: vi.fn(async () => ({ model: 'a', provider: 'p', effectiveContextLength: 1000, capabilities: {} })),
    adminModelOptions: vi.fn(async () => ({ model: 'a', provider: 'p', providers: [{ slug: 'p', name: 'P', isCurrent: true, models: ['a', 'b'] }] })),
    adminSetModel: vi.fn(async () => ({ ok: true }))
  })
  const { rerender } = render(<ChatView storedId={null} profile="nim" displayName="Nim" />)
  await userEvent.click(await screen.findByRole('combobox', { name: /^Model: a · Nim/ }))
  await userEvent.click(await screen.findByRole('option', { name: 'b' }))
  expect(screen.getByRole('combobox', { name: /^Model: b · Nim/ })).toBeInTheDocument()
  rerender(<ChatView storedId="s1" profile="nim" displayName="Nim" />)
  await screen.findByText('Sum up the report!')
  rerender(<ChatView storedId={null} profile="nim" displayName="Nim" />)
  expect(await screen.findByRole('combobox', { name: /^Model: a · Nim/ })).toBeInTheDocument()
})

test('typing "/" opens the slash command list; picking /model runs it and clears the input', async () => {
  await openView()
  const input = await screen.findByPlaceholderText('Write to Nisso… (↵ send · ⇧↵ new line · ⌘⇧M switch model)')
  await userEvent.type(input, '/')
  const item = await screen.findByText('Switch model')
  expect(item).toBeInTheDocument()
  await userEvent.click(item)
  await waitFor(() => expect(input).toHaveValue(''))
  expect(screen.queryByText('Switch model')).toBeNull()
})

test('/tab executes against the pane host and strips the typed text', async () => {
  const m = mockChatApi()
  const open = vi.fn()
  const h = { openItem: vi.fn(), openTask: vi.fn(), open, close: vi.fn(), selectedKey: null }
  render(
    <PaneHostProvider value={h}>
      <ChatView storedId="s1" profile="default" />
    </PaneHostProvider>
  )
  await waitFor(() => expect(m.api.chatOpen).toHaveBeenCalled())
  const input = await screen.findByPlaceholderText('Write to Nisso… (↵ send · ⇧↵ new line · ⌘⇧M switch model)')
  await userEvent.type(input, '/')
  await userEvent.click(await screen.findByText('Open in new tab'))
  expect(open).toHaveBeenCalledWith(expect.objectContaining({ kind: 'chat', sessionId: 's1' }), { newColumn: true })
  await waitFor(() => expect(input).toHaveValue(''))
})

test('a non-leading "/" (path) does not open the slash list and Enter sends the message', async () => {
  const m = await openView()
  const input = await screen.findByPlaceholderText('Write to Nisso… (↵ send · ⇧↵ new line · ⌘⇧M switch model)')
  await userEvent.type(input, 'look at /tmp/x.md')
  expect(screen.queryByText('Switch model')).toBeNull()
  await userEvent.type(input, '{Enter}')
  await waitFor(() => expect(m.api.chatSubmit).toHaveBeenCalledWith('s1', 'look at /tmp/x.md'))
})

test('a leading space before "/" does not open the slash list', async () => {
  await openView()
  const input = await screen.findByPlaceholderText('Write to Nisso… (↵ send · ⇧↵ new line · ⌘⇧M switch model)')
  await userEvent.type(input, ' /')
  expect(screen.queryByText('Switch model')).toBeNull()
})

test('the files header and the chat header use the shared view-head primitive/class', async () => {
  await openView({ title: 'Address' })
  await screen.findByText('Sum up the report!')
  const head = document.querySelector('header.view-head')
  expect(head).not.toBeNull()
  expect(head!.querySelector('.view-head-title')).not.toBeNull()
  expect(head!.querySelector('.view-head-meta')).not.toBeNull()
})

async function openWithCommands(slash?: object) {
  const m = mockChatApi()
  m.api.chatCommands.mockResolvedValue(ENGINE_COMMANDS)
  if (slash) m.api.chatSlash.mockResolvedValue(slash as never)
  render(<ChatView storedId="s1" profile="default" />)
  await waitFor(() => expect(m.api.chatCommands).toHaveBeenCalledWith('default', 's1'))
  await screen.findByText('Sum up the report!')
  return m
}

const ENGINE_COMMANDS = [
  { name: 'usage', description: 'Token usage', category: 'info', kind: 'command' as const, takesArg: false },
  { name: 'save', description: 'Save', hint: '/save [name]', category: 'session', kind: 'command' as const, takesArg: true },
  { name: 'seo-audit', description: 'SEO review', category: 'skills', kind: 'skill' as const, takesArg: true }
]

test('"/" lists the app and engine commands grouped; a no-arg command runs and its output shows', async () => {
  const m = await openWithCommands({ kind: 'output', text: 'Context: 10k / 200k' })
  const input = await screen.findByPlaceholderText(/Write to Nisso/)
  await userEvent.type(input, '/')
  const menu = await screen.findByRole('listbox', { name: 'Commands' })
  for (const t of [IDENTITY.productName, 'Info', 'Session', 'Skills', '/usage', '/seo-audit', 'SEO review']) {
    expect(within(menu).getByText(t)).toBeInTheDocument()
  }
  await userEvent.type(input, 'usa')
  expect(within(menu).queryByText('/seo-audit')).toBeNull()
  await userEvent.keyboard('{Enter}')
  await waitFor(() => expect(m.api.chatSlash).toHaveBeenCalledWith('s1', '/usage'))
  expect(await screen.findByText('Context: 10k / 200k')).toBeInTheDocument()
  expect(input).toHaveValue('')
  expect(m.api.chatSubmit).not.toHaveBeenCalled()
})

test('a command with an argument fills "/name " and Enter runs it; a skill reply is sent as the prompt', async () => {
  const m = await openWithCommands({ kind: 'send', message: 'FULL SKILL PROMPT', display: '/seo-audit example.com' })
  const input = await screen.findByPlaceholderText(/Write to Nisso/)
  await userEvent.type(input, '/seo')
  await userEvent.click(await screen.findByText('SEO review'))
  await waitFor(() => expect(input).toHaveValue('/seo-audit '))
  await userEvent.type(input, 'example.com{Enter}')
  await waitFor(() => expect(m.api.chatSlash).toHaveBeenCalledWith('s1', '/seo-audit example.com'))
  await waitFor(() => expect(m.api.chatSubmit).toHaveBeenCalledWith('s1', 'FULL SKILL PROMPT'))
  expect(await screen.findByText('/seo-audit example.com')).toBeInTheDocument()
})

test('an unknown "/word" is sent as a normal message', async () => {
  const m = await openWithCommands()
  const input = await screen.findByPlaceholderText(/Write to Nisso/)
  await userEvent.type(input, '/Users/x.md look at it{Enter}')
  await waitFor(() => expect(m.api.chatSubmit).toHaveBeenCalledWith('s1', '/Users/x.md look at it'))
  expect(m.api.chatSlash).not.toHaveBeenCalled()
})

test('the context meter shows the session occupancy and opens the breakdown on click', async () => {
  const m = mockChatApi()
  Object.assign(m.api, {
    adminModelInfo: vi.fn(async () => ({ model: 'a', provider: 'p', effectiveContextLength: 1_000_000, capabilities: {} })),
    adminModelOptions: vi.fn(async () => ({ model: 'a', provider: 'p', providers: [{ slug: 'p', name: 'P', isCurrent: true, models: ['a'] }] }))
  })
  m.api.chatUsage.mockResolvedValue({ contextUsed: 50_000, contextMax: 200_000, input: 40_000, output: 2_000, reasoning: 0, calls: 4, cacheHitPct: 75, compressions: 0 })
  m.api.chatContextBreakdown.mockResolvedValue({
    categories: [{ id: 'system_prompt', label: 'Rendszerprompt', tokens: 30_000 }, { id: 'conversation', label: 'Conversation', tokens: 20_000 }],
    contextUsed: 50_000, contextMax: 200_000, estimated: false
  })
  render(<ChatView storedId="s1" profile="default" />)
  const meter = await screen.findByRole('button', { name: 'Context usage' })
  await waitFor(() => expect(meter).toHaveTextContent('25%'))
  expect(screen.queryByText(/1000k tokens/)).toBeNull()
  await userEvent.click(meter)
  const pop = await screen.findByRole('dialog', { name: 'Context breakdown' })
  expect(await within(pop).findByText('Rendszerprompt')).toBeInTheDocument()
  expect(within(pop).getByText('Conversation')).toBeInTheDocument()
  expect(within(pop).getByText('Free')).toBeInTheDocument()
  expect(within(pop).getByText('Cache 75%')).toBeInTheDocument()
  expect(m.api.chatContextBreakdown).toHaveBeenCalledWith('s1')
})

test('embedded: no header row (the host card has its own title), the composer stays', async () => {
  const m = mockChatApi({ title: 'Discussing: Report' })
  const { container } = render(<ChatView storedId="s1" profile="default" embedded />)
  await waitFor(() => expect(m.api.chatOpen).toHaveBeenCalledWith('s1', 'default'))
  expect(await screen.findByText('Sum up the report!')).toBeInTheDocument()
  expect(screen.queryByText('Discussing: Report')).toBeNull()
  expect(container.querySelector('.chat')).toHaveClass('chat-embedded')
  expect(screen.getByRole('textbox')).toBeInTheDocument()
})

test('a draft prefills the composer once and is not sent', async () => {
  const m = mockChatApi({})
  render(<ChatView storedId={null} profile="seo" draft="I would like to change the “Report” app:" />)
  const box = await screen.findByRole('textbox')
  await waitFor(() => expect(box).toHaveValue('I would like to change the “Report” app:'))
  expect(m.api.chatSubmit).not.toHaveBeenCalled()
})

test('the tool calls of a turn collapse into one pill that opens to the single cards', async () => {
  const m = await openView()
  await screen.findByText('Sum up the report!')
  await userEvent.type(screen.getByRole('textbox'), 'Look at it{Enter}')
  m.emit('message.start')
  m.emit('tool.start', { tool_id: 'a', name: 'skill_view', args: { name: 'web-reader' } })
  m.emit('tool.complete', { tool_id: 'a', name: 'skill_view', result: 'ok', duration_s: 0.7 })
  m.emit('tool.start', { tool_id: 'b', name: 'terminal', args: { command: 'yt-dlp x' } })
  m.emit('tool.complete', { tool_id: 'b', name: 'terminal', result: 'ok', duration_s: 5.7 })
  m.emit('message.complete', { text: '', status: 'complete' })
  const group = await screen.findByRole('button', { name: /2 step/ })
  expect(screen.queryByRole('button', { name: /yt-dlp x/ })).toBeNull()
  await userEvent.click(group)
  expect(screen.getByRole('button', { name: /web-reader/ })).toBeInTheDocument()
  expect(screen.getByRole('button', { name: /yt-dlp x/ })).toBeInTheDocument()
})

test('reasoning between tool calls does not split the group', async () => {
  const m = await openView()
  await screen.findByText('Sum up the report!')
  await userEvent.type(screen.getByRole('textbox'), 'Look at it{Enter}')
  m.emit('message.start')
  m.emit('reasoning.delta', { text: 'First I look at the skill.' })
  m.emit('tool.start', { tool_id: 'a', name: 'skill_view', args: { name: 'web-reader' } })
  m.emit('tool.complete', { tool_id: 'a', name: 'skill_view', result: 'ok', duration_s: 0.7 })
  m.emit('tool.start', { tool_id: 'b', name: 'terminal', args: { command: 'yt-dlp x' } })
  m.emit('tool.complete', { tool_id: 'b', name: 'terminal', result: 'ok', duration_s: 5.7 })
  m.emit('tool.start', { tool_id: 'c', name: 'kanban_comment', args: { board: 'products' } })
  m.emit('tool.complete', { tool_id: 'c', name: 'kanban_comment', result: 'ok', duration_s: 0.6 })
  m.emit('message.complete', { text: '', status: 'complete' })
  const group = await screen.findByRole('button', { name: /3 step/ })
  const msg = group.closest('.msg-assistant') as HTMLElement
  expect(msg.querySelectorAll('.turn-pill')).toHaveLength(1)
  expect(within(msg).queryByRole('button', { name: /Thinking/ })).toBeNull()
  await userEvent.click(group)
  expect(within(msg).getByRole('button', { name: /Thinking/ })).toBeInTheDocument()
  expect(within(msg).getByRole('button', { name: /products/ })).toBeInTheDocument()
})

const openTurnRows: OpenedSession['rows'] = [
  { id: 1, role: 'user', content: 'Look at it', tool_calls: null, tool_name: null, tool_call_id: null, timestamp: 1 },
  { id: 2, role: 'assistant', content: null, tool_calls: [{ id: 'a', function: { name: 'terminal', arguments: '{}' } }], tool_name: null, tool_call_id: null, timestamp: 2 }
]

test('reopening a running turn continues its reply instead of starting a second one', async () => {
  const m = mockChatApi({ running: true, rows: openTurnRows })
  const { result } = renderHook(() => useChatSession('s1', 'default'))
  await waitFor(() => expect(result.current.messages).toHaveLength(2))
  m.emit('message.delta', { text: 'Done.' })
  expect(result.current.messages).toHaveLength(2)
  expect(result.current.messages[1].parts.map((p) => p.type)).toEqual(['tool-call', 'text'])
})

test('stopping a reopened turn that no longer runs ends its reply', async () => {
  const m = mockChatApi({ running: true, rows: openTurnRows })
  m.api.chatInterrupt = vi.fn(async () => ({ status: 'not_interrupted' }))
  const { result } = renderHook(() => useChatSession('s1', 'default'))
  await waitFor(() => expect(result.current.isRunning).toBe(true))
  await act(async () => result.current.stop())
  expect(result.current.isRunning).toBe(false)
})

test('commentary, reasoning and calls of a turn form one block above the pill', async () => {
  const m = await openView()
  await screen.findByText('Sum up the report!')
  await userEvent.type(screen.getByRole('textbox'), 'Look at it{Enter}')
  m.emit('message.start')
  m.emit('reasoning.delta', { text: 'A thought.' })
  m.emit('message.delta', { text: 'I look at it.' })
  m.emit('tool.start', { tool_id: 'a', name: 'terminal', args: { command: 'ls' } })
  m.emit('tool.complete', { tool_id: 'a', name: 'terminal', result: 'ok' })
  m.emit('message.delta', { text: 'I am done.' })
  const msg = (await screen.findByText('I am done.')).closest('.msg-assistant') as HTMLElement
  expect(within(msg).queryByText('I look at it.')).toBeNull()
  expect(msg.querySelectorAll('.turn-pill')).toHaveLength(1)
  const pill = within(msg).getByRole('button', { name: /Working/ })
  await userEvent.click(pill)
  const card = msg.querySelector('.turn-card') as HTMLElement
  expect(within(card).getByText('I look at it.')).toBeInTheDocument()
  expect(within(card).getByRole('button', { name: /Thinking/ })).toBeInTheDocument()
  expect(card.compareDocumentPosition(pill) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
})

test('an image a tool made stays visible outside the closed work block', async () => {
  const m = await openView()
  await screen.findByText('Sum up the report!')
  await userEvent.type(screen.getByRole('textbox'), 'Rajzolj{Enter}')
  m.api.chatImage = vi.fn(async () => 'data:image/png;base64,YQ==')
  m.emit('message.start')
  m.emit('tool.start', { tool_id: 'a', name: 'image_generate', args: {} })
  m.emit('tool.complete', { tool_id: 'a', name: 'image_generate', result: 'ok', image_path: '/tmp/picture.png' })
  expect(await screen.findByAltText('picture.png')).toBeInTheDocument()
  expect(document.querySelector('.turn-card')).toBeNull()
})

test('the skill card shows as soon as the call finished', async () => {
  const m = await openView()
  await screen.findByText('Sum up the report!')
  await userEvent.type(screen.getByRole('textbox'), 'Tanuld meg{Enter}')
  m.emit('message.start')
  m.emit('tool.start', { tool_id: 'a', name: 'skill_manage', args: { action: 'create', name: 'weekly-report' } })
  expect(screen.queryByText('weekly-report', { selector: 'strong' })).toBeNull()
  m.emit('tool.complete', { tool_id: 'a', name: 'skill_manage', result: { success: true } })
  expect(await screen.findByText('weekly-report', { selector: 'strong' })).toBeInTheDocument()
})

test('a reloaded conversation shows its skill card', async () => {
  await openView({
    rows: [
      {
        id: 1, role: 'assistant', content: null, tool_name: null, tool_call_id: null, timestamp: 1,
        tool_calls: [{ id: 'a', function: { name: 'skill_manage', arguments: '{"action":"patch","name":"weekly-report"}' } }]
      },
      { id: 2, role: 'tool', content: '{"success": true}', tool_calls: null, tool_name: 'skill_manage', tool_call_id: 'a', timestamp: 2 }
    ]
  })
  expect(await screen.findByText('weekly-report', { selector: 'strong' })).toBeInTheDocument()
})

test('a background review shows its skill card', async () => {
  const m = await openView()
  await screen.findByText('Sum up the report!')
  m.api.chatLearnedSkills.mockResolvedValue([{ name: 'weekly-report', created: false, at: Date.now() }])
  m.emit('review.summary', { text: 'x' })
  expect(await screen.findAllByText('weekly-report', { selector: 'strong' })).toHaveLength(1)
})

test('a skill the bot and the review both changed has one card', async () => {
  const m = mockChatApi({
    rows: [
      {
        id: 1, role: 'assistant', content: null, tool_name: null, tool_call_id: null, timestamp: 1,
        tool_calls: [{ id: 'a', function: { name: 'skill_manage', arguments: '{"action":"create","name":"weekly-report"}' } }]
      },
      { id: 2, role: 'tool', content: '{"success": true}', tool_calls: null, tool_name: 'skill_manage', tool_call_id: 'a', timestamp: 2 }
    ]
  })
  m.api.chatLearnedSkills.mockResolvedValue([{ name: 'weekly-report', created: false, at: Date.now() }, { name: 'another', created: false, at: Date.now() }])
  render(<ChatView storedId="s1" profile="default" />)
  await screen.findByText('another', { selector: 'strong' })
  expect(screen.getAllByText('weekly-report', { selector: 'strong' })).toHaveLength(1)
  expect(screen.getByText(/Nisso learned a new skill/)).toBeInTheDocument()
})

test('a review in a conversation this view created shows its card too', async () => {
  const m = mockChatApi()
  render(<ChatView storedId={null} profile="default" />)
  await userEvent.type(screen.getByRole('textbox'), 'Hello{Enter}')
  await waitFor(() => expect(m.api.chatSubmit).toHaveBeenCalled())
  m.emit('message.complete', { text: 'Hello!', status: 'complete' }, 'new1')
  m.api.chatLearnedSkills.mockResolvedValue([{ name: 'weekly-report', created: false, at: Date.now() + 1000 }])
  m.emit('review.summary', { text: 'x' }, 'new1')
  expect(await screen.findByText('weekly-report', { selector: 'strong' })).toBeInTheDocument()
})

const logo = () => document.querySelector('.chat-empty-logo')

test('an empty new chat shows the logo until the first send', async () => {
  mockChatApi()
  render(<ChatView storedId={null} profile="default" />)
  expect(logo()).toHaveAttribute('aria-hidden', 'true')
  await userEvent.type(screen.getByRole('textbox'), 'Hello{Enter}')
  await waitFor(() => expect(logo()).toBeNull())
})

test('no logo in an embedded or a stored chat', async () => {
  mockChatApi()
  const v = render(<ChatView storedId={null} profile="default" embedded />)
  expect(logo()).toBeNull()
  v.unmount()
  render(<ChatView storedId="s1" profile="default" />)
  expect(logo()).toBeNull()
})

test('while the bot waits for an answer, the text it asks about stays visible', async () => {
  const m = await openView()
  await screen.findByText('Sum up the report!')
  await userEvent.type(screen.getByRole('textbox'), 'Choose{Enter}')
  m.emit('message.start')
  m.emit('message.delta', { text: 'Plan A is quick, plan B is thorough.' })
  m.emit('tool.start', { tool_id: 'a', name: 'clarify', args: { question: 'Which one should it be?' } })
  expect(screen.queryByText('Plan A is quick, plan B is thorough.')).toBeNull()
  m.request({ id: 'srq-1', method: 'clarify', params: { question: 'Which one should it be?', choices: ['A', 'B'] } })
  expect(await screen.findByText('Plan A is quick, plan B is thorough.')).toBeInTheDocument()
  m.emit('request.cancel', { id: 'srq-1' })
  await waitFor(() => expect(screen.queryByText('Plan A is quick, plan B is thorough.')).toBeNull())
})

test('a conversation started elsewhere opens with its model and sends its files', async () => {
  const m = mockChatApi()
  render(<ChatView storedId={null} profile="default" draft="Look at it" sendDraft start={{ files: [{ name: 'a.txt', path: '/up/a.txt' }], model: 'haiku' }} />)
  await waitFor(() => expect(m.api.chatSubmit).toHaveBeenCalledWith(expect.any(String), 'Look at it', ['/up/a.txt']))
  expect(m.api.chatCreate).toHaveBeenCalledWith('default', undefined, 'haiku')
  expect(m.api.chatSubmit).toHaveBeenCalledTimes(1)
})

test('a command started elsewhere runs as a command, and its files wait in the composer', async () => {
  const m = mockChatApi()
  const chatSlash = vi.fn(async () => ({ kind: 'output', text: 'ok' }))
  Object.assign(m.api, { chatSlash })
  render(<ChatView storedId={null} profile="default" draft="/status" sendDraft start={{ command: true, files: [{ name: 'a.txt', path: '/up/a.txt' }] }} />)
  await waitFor(() => expect(chatSlash).toHaveBeenCalledWith(expect.any(String), '/status'))
  expect(m.api.chatSubmit).not.toHaveBeenCalled()
  expect(screen.getByText('a.txt')).toBeInTheDocument()
})

test('in the small window the message field has a short hint', async () => {
  mockChatApi()
  render(<ChatView storedId={null} profile="nim" displayName="Nim" small />)
  expect((await screen.findByRole('textbox')).getAttribute('placeholder')).not.toMatch(/⌘/)
})

test('Esc in the small window is not for the running answer: the window closes', async () => {
  const m = mockChatApi()
  render(<ChatView storedId="s1" profile="default" small />)
  await screen.findByText('Dolgozz', { exact: false }).catch(() => null)
  m.emit('message.start')
  await screen.findByRole('button', { name: 'Stop' })
  const escaped = vi.fn()
  window.addEventListener('keydown', escaped)
  fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Escape' })
  window.removeEventListener('keydown', escaped)
  expect(escaped.mock.calls[0][0].defaultPrevented).toBe(false)
  expect(m.api.chatInterrupt).not.toHaveBeenCalled()
})

test('what was said in the other window shows up here once, above its answer', async () => {
  const m = mockChatApi()
  render(<ChatView storedId="s1" profile="default" />)
  await waitFor(() => expect(m.api.chatOpen).toHaveBeenCalled())
  await act(async () => {})
  m.emit('message.start')
  m.emit(SAID, { from: 'edge', text: 'Asked at the side' })
  m.emit('message.delta', { text: 'The answer' })
  const asked = await screen.findByText('Asked at the side')
  expect(asked.compareDocumentPosition(await screen.findByText('The answer')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  m.emit(SAID, { from: 'desktop', text: 'Said here' })
  expect(screen.queryByText('Said here')).toBeNull()
})

test("a bot's question about a task is a quiet line, not the owner's bubble, loaded and live", async () => {
  const line = '@kutato asks about the task “Copy”: In English too?'
  const text = questionText('kutato', 'Copy', 'In English too?')
  const m = mockChatApi({ rows: [{ id: 1, role: 'user', content: text, tool_calls: null, tool_name: null, tool_call_id: null, timestamp: 1 }, { id: 2, role: 'assistant', content: 'Yes.', tool_calls: null, tool_name: null, tool_call_id: null, timestamp: 2 }] })
  const { container } = render(<ChatView storedId="s1" profile="default" />)
  expect((await screen.findByText(line)).closest('.msg')).toHaveClass('msg-system')
  m.emit('status.update', { kind: 'process', text })
  await waitFor(() => expect(screen.getAllByText(line)).toHaveLength(2))
  expect(container.querySelector('.msg-user')).toBeNull()
  expect(container).not.toHaveTextContent(/hermes/i)
})
