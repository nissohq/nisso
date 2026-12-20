import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { encodeError } from '../../shared/i18n/errors'
import type { OpenedSession } from '../../shared/chat'
import { ChatView } from './ChatView'
import { mockChatApi, opened, transcript } from './testApi'

async function openView(open: Partial<OpenedSession> = {}, onSend = vi.fn(async () => ({ storedId: 's1', profile: 'default' }))) {
  const m = mockChatApi(open)
  const view = render(<ChatView storedId="s1" profile="default" embedded onSend={onSend} placeholder="Say" />)
  await screen.findByText('Sum up the report!')
  return { ...m, view, onSend }
}
const bubbles = () => [...document.querySelectorAll('.msg')].map((e) => (e.classList.contains('msg-user') ? `me: ${e.textContent}` : `bot: ${e.querySelector('.md')?.textContent ?? ''}`))

test('onSend takes the place of chatSubmit; the message and the running state show at once', async () => {
  const { api, onSend } = await openView()
  await userEvent.type(screen.getByRole('textbox', { name: 'Say' }), 'Why?{Enter}')
  expect(onSend).toHaveBeenCalledWith('Why?', [])
  expect(api.chatSubmit).not.toHaveBeenCalled()
  expect(screen.getByText('Why?')).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Stop' })).toBeInTheDocument()
})

test('while the bot works a message is never steered into the turn: it stays below and is answered after it', async () => {
  const { api, onSend, emit } = await openView({ running: true })
  await userEvent.type(screen.getByRole('textbox', { name: 'Say' }), 'And English?{Enter}')
  expect(onSend).toHaveBeenCalledWith('And English?', [])
  expect(api.chatSteer).not.toHaveBeenCalled()
  // A tool batch and more text: still the old turn.
  emit('tool.start', { tool_id: 't9', name: 'terminal', args: {} })
  emit('tool.complete', { tool_id: 't9', name: 'terminal', result: 'ok' })
  emit('message.delta', { text: 'Old answer.' })
  emit('message.complete', { text: 'Old answer.', status: 'complete' })
  await waitFor(() => expect(bubbles().slice(-2)).toEqual(['bot: Old answer.', 'me: And English?']))
  emit('message.start')
  emit('message.delta', { text: 'New answer.' })
  emit('message.complete', { text: 'New answer.', status: 'complete' })
  await waitFor(() => expect(bubbles().slice(-3)).toEqual(['bot: Old answer.', 'me: And English?', 'bot: New answer.']))
})

test('the send button next to Stop goes the same way', async () => {
  const { api, onSend } = await openView({ running: true })
  await userEvent.type(screen.getByRole('textbox', { name: 'Say' }), 'And English?')
  await userEvent.click(screen.getByRole('button', { name: 'Send' }))
  expect(onSend).toHaveBeenCalledTimes(1)
  expect(api.chatSteer).not.toHaveBeenCalled()
})

test('a conversation loaded again while the message is on its way still shows it', async () => {
  const { emit, api } = await openView({ running: true }, vi.fn(() => new Promise<never>(() => {})))
  await userEvent.type(screen.getByRole('textbox', { name: 'Say' }), 'And English?{Enter}')
  emit('resync')
  await waitFor(() => expect(api.chatOpen).toHaveBeenCalledTimes(2))
  await act(async () => {})
  await waitFor(() => expect(bubbles()).toContain('me: And English?'))
})

test('files go along, also while the bot works, and stay when it failed', async () => {
  const onSend = vi.fn().mockRejectedValueOnce(new Error('No connection')).mockResolvedValue({ storedId: 's1', profile: 'default' })
  const { view } = await openView({ running: true }, onSend)
  await userEvent.upload(view.container.querySelector('input[type=file]') as HTMLInputElement, new File(['abc'], 'a.txt'))
  const field = screen.getByRole('textbox', { name: 'Say' })
  await waitFor(() => expect(window.nisso.chatUploadFile).toHaveBeenCalled())
  await userEvent.type(field, 'See this{Enter}')
  expect(onSend).toHaveBeenCalledWith('See this', ['/h/uploads/web-1-a.txt'])
  expect(await screen.findByRole('alert')).toHaveTextContent('No connection')
  await waitFor(() => expect(field).toHaveValue('See this'))
  await userEvent.type(field, '{Enter}')
  expect(onSend).toHaveBeenCalledTimes(2)
  expect(onSend).toHaveBeenLastCalledWith('See this', ['/h/uploads/web-1-a.txt'])
})

test('a file that is gone is named, its chip asks for it again, and the text comes back', async () => {
  const onSend = vi.fn().mockRejectedValue(new Error(encodeError('chat.attachedGone', { name: 'a.txt', file: 'web-1-a.txt' })))
  const { view } = await openView({}, onSend)
  await userEvent.upload(view.container.querySelector('input[type=file]') as HTMLInputElement, new File(['abc'], 'a.txt'))
  await userEvent.type(screen.getByRole('textbox', { name: 'Say' }), 'See this{Enter}')
  expect(await screen.findByRole('alert')).toHaveTextContent('No longer on the machine: a.txt')
  expect(screen.getByText('Attach again')).toBeInTheDocument()
  expect(screen.getByRole('textbox', { name: 'Say' })).toHaveValue('See this')
})

test.each(['mobile.macOffline', 'mobile.noAnswer'])('not known whether it went out (%s): the text is back, and goes with the chip once the conversation shows it', async (code) => {
  const onSend = vi.fn().mockRejectedValue(new Error(encodeError(code)))
  const { view, api, emit } = await openView({}, onSend)
  await userEvent.upload(view.container.querySelector('input[type=file]') as HTMLInputElement, new File(['abc'], 'a.txt'))
  const field = screen.getByRole('textbox', { name: 'Say' })
  await userEvent.type(field, 'See this{Enter}')
  await waitFor(() => expect(field).toHaveValue('See this'))
  const row = { id: 99, role: 'user', content: 'See this\n@file:/h/uploads/web-1-a.txt', tool_calls: null, tool_name: null, tool_call_id: null, timestamp: 1_700_000_100 } as const
  vi.mocked(api.chatOpen).mockResolvedValue(opened('s1', { rows: [...transcript, row] }))
  emit('resync')
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Remove a.txt' })).toBeNull())
  expect(field).toHaveValue('')
  view.unmount()
  await act(async () => {})
  expect(api.chatForgetFile).not.toHaveBeenCalled()
})

test('one that became read-only can still be written in: onSend finds where', async () => {
  const { onSend } = await openView({ readOnly: 'elsewhere' })
  await userEvent.type(screen.getByRole('textbox', { name: 'Say' }), 'Why?{Enter}')
  expect(onSend).toHaveBeenCalledTimes(1)
})

test('a /command goes as ever', async () => {
  const m = mockChatApi()
  m.api.chatCommands.mockResolvedValue([{ name: 'status', description: 'Status', takesArg: false }] as never)
  const onSend = vi.fn(async () => ({ storedId: 's1', profile: 'default' }))
  render(<ChatView storedId="s1" profile="default" embedded onSend={onSend} placeholder="Say" />)
  await screen.findByText('Sum up the report!')
  await waitFor(() => expect(m.api.chatCommands).toHaveBeenCalled())
  await userEvent.type(screen.getByRole('textbox', { name: 'Say' }), '/status now{Enter}')
  await waitFor(() => expect(m.api.chatSlash).toHaveBeenCalledWith('s1', '/status now'))
  expect(onSend).not.toHaveBeenCalled()
})

test('autoFocus off: neither opening nor a starting turn takes the focus', async () => {
  const m = mockChatApi()
  m.api.chatOpen.mockResolvedValue(opened('s1', { rows: transcript }))
  render(<ChatView storedId="s1" profile="default" embedded autoFocus={false} />)
  await screen.findByText('Sum up the report!')
  m.emit('message.start')
  expect(document.body).toHaveFocus()
})

test('a message that fails while the next one is being typed comes back before it', async () => {
  let fail: (e: Error) => void = () => {}
  const onSend = vi.fn(() => new Promise<never>((_r, reject) => (fail = reject)))
  for (const running of [false, true]) {
    const { view } = await openView({ running }, onSend)
    const field = screen.getByRole('textbox', { name: 'Say' })
    await userEvent.type(field, 'First{Enter}')
    await userEvent.type(field, 'and the next')
    await act(async () => fail(new Error('No connection')))
    await waitFor(() => expect(field).toHaveValue('First\n\nand the next'))
    expect(screen.getByRole('alert')).toHaveTextContent('No connection')
    view.unmount()
  }
})

describe('a /command that becomes a message to the bot', () => {
  async function slash(onSend: ReturnType<typeof vi.fn> | undefined) {
    const m = mockChatApi()
    m.api.chatCommands.mockResolvedValue([{ name: 'plan', description: 'Plan', takesArg: true }] as never)
    m.api.chatSlash.mockResolvedValue({ kind: 'send', message: 'The whole skill', display: '/plan it' } as never)
    render(<ChatView storedId="s1" profile="default" embedded onSend={onSend as never} placeholder="Say" />)
    await screen.findByText('Sum up the report!')
    await userEvent.type(screen.getByRole('textbox', { name: 'Say' }), '/plan it{Enter}')
    await waitFor(() => expect(m.api.chatSlash).toHaveBeenCalledWith('s1', '/plan it'))
    return m
  }
  test('goes through onSend, and shows as the command', async () => {
    const onSend = vi.fn(async () => ({ storedId: 's1', profile: 'default' }))
    const { api } = await slash(onSend)
    await waitFor(() => expect(onSend).toHaveBeenCalledExactlyOnceWith('The whole skill', []))
    expect(api.chatSubmit).not.toHaveBeenCalled()
    await waitFor(() => expect(bubbles()).toContain('me: /plan it'))
  })
  test('that fails comes back as the command', async () => {
    await slash(vi.fn(async () => { throw new Error('No connection') }))
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Say' })).toHaveValue('/plan it'))
    expect(screen.getByRole('alert')).toHaveTextContent('No connection')
    expect(bubbles()).not.toContain('me: /plan it')
  })
  test('without onSend goes as ever', async () => {
    const { api } = await slash(undefined)
    await waitFor(() => expect(api.chatSubmit).toHaveBeenCalledWith('s1', 'The whole skill'))
  })
})
