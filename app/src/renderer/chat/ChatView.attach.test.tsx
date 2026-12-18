import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { StrictMode } from 'react'
import { encodeError } from '../../shared/i18n/errors'
import type { UploadOpts } from '../../shared/ipc'
import { ChatView } from './ChatView'
import { mockChatApi, opened, transcript } from './testApi'

async function mount(over: Record<string, unknown> = {}) {
  const m = mockChatApi()
  Object.assign(m.api, over)
  render(<ChatView storedId="s1" profile="default" />)
  await waitFor(() => expect(m.api.chatOpen).toHaveBeenCalled())
  await screen.findByRole('button', { name: 'Attach a file' })
  return { ...m, chatUploadFile: m.api.chatUploadFile as unknown as ReturnType<typeof vi.fn> }
}

const pick = (name = 'notes.txt') => {
  const input = document.querySelector('input[type="file"]') as HTMLInputElement
  return userEvent.upload(input, new File(['abc'], name, { type: 'text/plain' }))
}

test('adding a file uploads it and shows a removable chip', async () => {
  const { chatUploadFile } = await mount()
  await pick()
  await waitFor(() => expect(chatUploadFile).toHaveBeenCalledTimes(1))
  expect(chatUploadFile.mock.calls[0][0].name).toBe('notes.txt')
  expect(chatUploadFile.mock.calls[0][1]).toBe('default')
  const chip = await screen.findByText('notes.txt')
  expect(chip).toBeInTheDocument()
  await userEvent.click(screen.getByRole('button', { name: 'Remove notes.txt' }))
  expect(screen.queryByText('notes.txt')).toBeNull()
})

test('send includes the uploaded attachment path, then clears the chips', async () => {
  const { api, emit } = await mount()
  await pick()
  await screen.findByText('notes.txt')
  await waitFor(() => expect(screen.getByRole('button', { name: 'Remove notes.txt' })).toBeEnabled())
  await userEvent.type(screen.getByRole('textbox'), 'Look at it{Enter}')
  await waitFor(() => expect(api.chatSubmit).toHaveBeenCalledWith('s1', 'Look at it', ['/h/uploads/web-1-notes.txt']))
  await waitFor(() => expect(screen.queryByText('notes.txt')).toBeNull())
  // the sent message shows the attached file as a chip in its bubble
  expect(screen.getByRole('button', { name: 'web-1-notes.txt' }).closest('.msg-user')).not.toBeNull()
  emit('message.complete', { text: 'ok' })
  await userEvent.type(screen.getByRole('textbox'), 'One more{Enter}')
  await waitFor(() => expect(api.chatSubmit).toHaveBeenLastCalledWith('s1', 'One more'))
})

test('upload failure shows a quiet error, no throw', async () => {
  await mount({ chatUploadFile: vi.fn().mockRejectedValue(new Error('[http] The engine returned an error (413).')) })
  await pick('large.bin')
  expect(await screen.findByRole('alert')).toHaveTextContent(/failed/i)
  expect(screen.queryByText('large.bin')).toBeNull()
})

const sized = (name: string, size: number) => Object.defineProperty(new File(['abc'], name), 'size', { value: size })
const input = () => document.querySelector('input[type="file"]') as HTMLInputElement
/** An upload that the test moves: how far it is, and its end. */
function held() {
  const ups: { name: string; progress: (n: number) => void; done: (path: string) => void; stopped: boolean }[] = []
  const chatUploadFile = vi.fn(
    (f: File, _p: string, o: UploadOpts) =>
      new Promise((done, fail) => {
        const up = { name: f.name, progress: (n: number) => act(() => o.onProgress(n)), done: (path: string) => done({ path, size: 1 }), stopped: false }
        ups.push(up)
        o.onStop(() => ((up.stopped = true), fail(new Error('stopped'))))
      })
  )
  return { ups, chatUploadFile }
}

test('a file over the limit is refused before it is sent, and the others still go', async () => {
  const { api } = await mount()
  const GB = 1024 ** 3
  await userEvent.upload(input(), [sized('film.mov', 2 * GB + 1), sized('full.zip', 2 * GB), new File(['abc'], 'notes.txt')])
  expect(await screen.findByText('notes.txt')).toBeInTheDocument()
  await waitFor(() => expect(vi.mocked(api.chatUploadFile).mock.calls.map((c) => c[0].name)).toEqual(['full.zip', 'notes.txt']))
  expect(screen.queryByText('film.mov')).toBeNull()
  expect(screen.getByRole('alert')).toHaveTextContent(/film\.mov.*2 GB/)
})

test('all picked files are shown at once, sent one by one, and say how far they are', async () => {
  const { ups, chatUploadFile } = held()
  await mount({ chatUploadFile })
  await userEvent.upload(input(), [sized('film.mov', 1e9), new File(['abc'], 'notes.txt')])
  expect(await screen.findByText('notes.txt')).toBeInTheDocument()
  expect(ups.map((u) => u.name)).toEqual(['film.mov'])
  ups[0].progress(0.379)
  expect(screen.getByText('37%')).toHaveAttribute('aria-hidden')
  const said = () => [...document.querySelectorAll('.composer-chips [role=status]')].map((e) => e.textContent)
  expect(said()).toEqual(['film.mov: 25% uploaded'])
  ups[0].progress(0.49)
  expect(said()).toEqual(['film.mov: 25% uploaded'])
  ups[0].done('/s/film.mov')
  await waitFor(() => expect(ups).toHaveLength(2))
  expect(screen.getByRole('button', { name: 'Remove film.mov' })).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Stop uploading notes.txt' })).toBeInTheDocument()
})

test('stopped: the upload ends, nothing is said, and the next one goes', async () => {
  const { ups, chatUploadFile } = held()
  await mount({ chatUploadFile })
  await userEvent.upload(input(), [sized('film.mov', 1e9), new File(['abc'], 'notes.txt')])
  await userEvent.click(await screen.findByRole('button', { name: 'Stop uploading film.mov' }))
  expect(ups[0].stopped).toBe(true)
  await waitFor(() => expect(ups.map((u) => u.name)).toEqual(['film.mov', 'notes.txt']))
  expect(screen.queryByText('film.mov')).toBeNull()
  expect(screen.queryByRole('alert')).toBeNull()
})

test('a finished file that is taken off is deleted; one that was sent is not', async () => {
  const { api } = await mount()
  await pick()
  await userEvent.click(await screen.findByRole('button', { name: 'Remove notes.txt' }))
  expect(api.chatForgetFile).toHaveBeenCalledExactlyOnceWith('/h/uploads/web-1-notes.txt')
  await pick('two.txt')
  await screen.findByRole('button', { name: 'Remove two.txt' })
  await userEvent.type(screen.getByRole('textbox'), 'Look{Enter}')
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Remove two.txt' })).toBeNull())
  cleanup()
  await act(async () => {})
  expect(api.chatForgetFile).toHaveBeenCalledTimes(1)
})

test('leaving drops what is under way and deletes what is there; so does another conversation and closing the page', async () => {
  for (const how of ['unmount', 'switch', 'close'] as const) {
    const { ups, chatUploadFile } = held()
    const m = mockChatApi()
    Object.assign(m.api, { chatUploadFile })
    const view = render(<ChatView storedId="s1" profile="default" />)
    await screen.findByRole('button', { name: 'Attach a file' })
    await userEvent.upload(input(), [new File(['a'], 'a.txt'), new File(['b'], 'b.txt')])
    ups[0].done('/s/a.txt')
    await waitFor(() => expect(ups).toHaveLength(2))
    if (how === 'unmount') view.unmount()
    else if (how === 'switch') view.rerender(<ChatView storedId="s2" profile="default" />)
    else act(() => void window.dispatchEvent(new Event('pagehide')))
    await waitFor(() => expect(m.api.chatForgetFile, how).toHaveBeenCalledExactlyOnceWith('/s/a.txt'))
    expect(ups[1].stopped, how).toBe(true)
    cleanup()
  }
})

test('a view that React builds twice keeps the files it was given', async () => {
  const { api } = mockChatApi()
  render(
    <StrictMode>
      <ChatView storedId={null} profile="default" start={{ files: [{ name: 'a.txt', path: '/s/a.txt' }] }} />
    </StrictMode>
  )
  expect(await screen.findByText('a.txt')).toBeInTheDocument()
  await act(async () => {})
  expect(api.chatForgetFile).not.toHaveBeenCalled()
})

test('a file that the machine no longer has: named, asked for again, the text stays; attached again it can go', async () => {
  const gone = new Error(encodeError('chat.attachedGone', { name: 'notes.txt', file: 'web-1-notes.txt' }))
  const { api } = await mount({ chatSubmit: vi.fn().mockRejectedValueOnce(gone).mockResolvedValue(undefined) })
  await userEvent.upload(input(), [new File(['a'], 'notes.txt'), new File(['b'], 'b.txt')])
  await screen.findByRole('button', { name: 'Remove b.txt' })
  await userEvent.type(screen.getByRole('textbox'), 'Look at it{Enter}')
  expect(await screen.findByText('Attach again')).toBeInTheDocument()
  expect(screen.getByRole('alert')).toHaveTextContent('No longer on the machine: notes.txt. Attach it again.')
  expect(screen.getByRole('textbox')).toHaveValue('Look at it')
  expect([...document.querySelectorAll('.msg-user')].filter((e) => e.textContent?.includes('Look at it'))).toEqual([])
  expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled()
  await pick()
  await waitFor(() => expect(screen.queryByText('Attach again')).toBeNull())
  await waitFor(() => expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled())
  await userEvent.click(screen.getByRole('button', { name: 'Send' }))
  await waitFor(() => expect(api.chatSubmit).toHaveBeenLastCalledWith('s1', 'Look at it', ['/h/uploads/web-1-b.txt', '/h/uploads/web-1-notes.txt']))
})

test('the same for the first message of a conversation', async () => {
  const m = mockChatApi()
  Object.assign(m.api, { chatSubmit: vi.fn().mockRejectedValue(new Error(encodeError('chat.attachedGone', { name: 'a.txt', file: 'a.txt' }))) })
  render(<ChatView storedId={null} profile="default" draft="Cut it" sendDraft start={{ files: [{ name: 'a.txt', path: '/s/a.txt' }] }} />)
  expect(await screen.findByText('Attach again')).toBeInTheDocument()
  expect(screen.getByRole('textbox')).toHaveValue('Cut it')
})

test('can send with attachments and empty text', async () => {
  const { api } = await mount()
  await pick()
  await waitFor(() => expect(screen.getByRole('button', { name: 'Remove notes.txt' })).toBeEnabled())
  const send = await screen.findByRole('button', { name: 'Send' })
  await waitFor(() => expect(send).toBeEnabled())
  await userEvent.click(send)
  await waitFor(() => expect(api.chatSubmit).toHaveBeenCalledWith('s1', '', ['/h/uploads/web-1-notes.txt']))
  await waitFor(() => expect(screen.queryByText('notes.txt')).toBeNull())
})

test('can send with attachments and empty text via Enter', async () => {
  const { api } = await mount()
  await pick()
  await waitFor(() => expect(screen.getByRole('button', { name: 'Remove notes.txt' })).toBeEnabled())
  await userEvent.type(screen.getByRole('textbox'), '{Enter}')
  await waitFor(() => expect(api.chatSubmit).toHaveBeenCalledWith('s1', '', ['/h/uploads/web-1-notes.txt']))
})

test('send is blocked while a chip is still uploading, and the chip stays', async () => {
  const { api } = await mount({ chatUploadFile: vi.fn(() => new Promise(() => {})) })
  await pick()
  await screen.findByText('notes.txt')
  await userEvent.type(screen.getByRole('textbox'), 'Look at it')
  expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled()
  await userEvent.type(screen.getByRole('textbox'), '{Enter}')
  expect(api.chatSubmit).not.toHaveBeenCalled()
  expect(screen.getByText('notes.txt')).toBeInTheDocument()
})

test('chips are not cleared when the send is not accepted', async () => {
  const { api } = await mount({ chatSubmit: vi.fn().mockRejectedValue(new Error('x')) })
  await pick()
  await waitFor(() => expect(screen.getByRole('button', { name: 'Remove notes.txt' })).toBeEnabled())
  await userEvent.type(screen.getByRole('textbox'), 'Look at it{Enter}')
  await waitFor(() => expect(api.chatSubmit).toHaveBeenCalled())
  await new Promise((r) => setTimeout(r, 20))
  expect(screen.getByText('notes.txt')).toBeInTheDocument()
})

test('Enter with a ready attachment and empty text does not send while a turn is running', async () => {
  const { api } = await mount()
  await userEvent.type(screen.getByRole('textbox'), 'First{Enter}')
  await waitFor(() => expect(api.chatSubmit).toHaveBeenCalledTimes(1)) // running until message.complete
  await pick()
  await waitFor(() => expect(screen.getByRole('button', { name: 'Remove notes.txt' })).toBeEnabled())
  await userEvent.type(screen.getByRole('textbox'), '{Enter}')
  await new Promise((r) => setTimeout(r, 20))
  expect(api.chatSubmit).toHaveBeenCalledTimes(1)
  expect(screen.getByText('notes.txt')).toBeInTheDocument()
})

test('what it hands to the preload gives nothing back: a return value would have to be cloned there', async () => {
  const back: unknown[] = []
  await mount({
    chatUploadFile: vi.fn(async (_f: File, _p: string, o: UploadOpts) => {
      act(() => void back.push(o.onStop(() => undefined), o.onProgress(0.5)))
      return { path: '/s/a', size: 1 }
    })
  })
  await pick()
  await screen.findByRole('button', { name: 'Remove notes.txt' })
  expect(back).toEqual([undefined, undefined])
})

/** The machine was asked to send, and nobody knows whether it did. */
const LOST = new Error(encodeError('chat.unavailable', { mayBeSent: 1 }))
const SHOWN = [...transcript, { id: 5, role: 'user', content: 'Look at it\n@file:/h/uploads/web-1-notes.txt', tool_calls: null, tool_name: null, tool_call_id: null, timestamp: 1_700_000_100 } as (typeof transcript)[number]]
async function lost(over: Record<string, unknown> = {}) {
  const m = await mount({ chatSubmit: vi.fn().mockRejectedValueOnce(LOST).mockResolvedValue({ status: 'streaming' }), ...over })
  await pick()
  await screen.findByRole('button', { name: 'Remove notes.txt' })
  await userEvent.type(screen.getByRole('textbox'), 'Look at it{Enter}')
  expect(await screen.findByRole('alert')).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Remove notes.txt' })).toBeInTheDocument()
  return m
}

test.each(['leaving', 'taking it off'])('not known whether it went out: %s deletes nothing', async (how) => {
  const { api } = await lost()
  if (how === 'leaving') cleanup()
  else await userEvent.click(screen.getByRole('button', { name: 'Remove notes.txt' }))
  await act(async () => {})
  expect(api.chatForgetFile).not.toHaveBeenCalled()
})

test('a message that was refused leaves its file to be deleted', async () => {
  const { api } = await lost({ chatSubmit: vi.fn().mockRejectedValue(new Error(encodeError('chat.sessionSettling'))) })
  cleanup()
  await waitFor(() => expect(api.chatForgetFile).toHaveBeenCalledTimes(1))
})

test('the conversation shows that it went out: its chip goes, and the text does not come back', async () => {
  const { api, emit } = await lost()
  vi.mocked(api.chatOpen).mockResolvedValue(opened('s1', { rows: SHOWN }))
  emit('resync')
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Remove notes.txt' })).toBeNull())
  expect(screen.getByRole('textbox')).toHaveValue('')
  expect(screen.queryByRole('alert')).toBeNull()
  expect(api.chatForgetFile).not.toHaveBeenCalled()
})

test('the conversation does not show it: the chip stays, and the text comes back once', async () => {
  const { api, emit } = await lost()
  emit('resync')
  await waitFor(() => expect(screen.getByRole('textbox')).toHaveValue('Look at it'))
  emit('resync')
  await waitFor(() => expect(api.chatOpen).toHaveBeenCalledTimes(3))
  await act(async () => {})
  expect(screen.getByRole('textbox')).toHaveValue('Look at it')
  expect(screen.getByRole('button', { name: 'Remove notes.txt' })).toBeInTheDocument()
  // It was only late.
  vi.mocked(api.chatOpen).mockResolvedValue(opened('s1', { rows: SHOWN }))
  emit('resync')
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Remove notes.txt' })).toBeNull())
  expect(screen.getByRole('textbox')).toHaveValue('')
})

test('only the answer was lost: after the turn the conversation is looked at again', async () => {
  const { api, emit } = await lost()
  vi.mocked(api.chatOpen).mockResolvedValue(opened('s1', { rows: SHOWN }))
  emit('message.start')
  emit('message.delta', { text: 'I see' })
  expect(api.chatOpen).toHaveBeenCalledTimes(1)
  emit('message.complete', { text: 'I see' })
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Remove notes.txt' })).toBeNull())
  expect(api.chatOpen).toHaveBeenCalledTimes(2)
})

const OLD = { id: 3, role: 'user', content: 'Look at it', tool_calls: null, tool_name: null, tool_call_id: null, timestamp: 1_700_000_100 } as (typeof transcript)[number]
test.each(['Look at it', ''])('while the conversation is not loaded a message with a file waits, and the composer says so: %j', async (text) => {
  const m = mockChatApi()
  const off = new Error(encodeError('mobile.macOffline'))
  vi.mocked(m.api.chatOpen).mockRejectedValueOnce(off).mockRejectedValueOnce(off).mockResolvedValue(opened('s1', { rows: [OLD, { ...OLD, id: 4, content: '@file:/h/uploads/old.txt' }] }))
  Object.assign(m.api, { chatSubmit: vi.fn().mockRejectedValue(off) })
  render(<ChatView storedId="s1" profile="default" />)
  await screen.findByRole('alert')
  vi.useFakeTimers({ shouldAdvanceTime: true })
  try {
    await pick()
    await screen.findByRole('button', { name: 'Remove notes.txt' })
    if (text) await userEvent.type(screen.getByRole('textbox'), text, { delay: null })
    expect(screen.getByText('You can send the file once the conversation has loaded.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled()
    await userEvent.type(screen.getByRole('textbox'), '{Enter}', { delay: null })
    expect(m.api.chatSubmit).not.toHaveBeenCalled()
    // It is tried again, without a new alarm each time.
    const alert = screen.getByRole('alert')
    await act(() => vi.advanceTimersByTimeAsync(5100))
    expect(m.api.chatOpen).toHaveBeenCalledTimes(2)
    expect(screen.getByRole('alert')).toBe(alert)
    await act(() => vi.advanceTimersByTimeAsync(5100))
    expect(m.api.chatOpen).toHaveBeenCalledTimes(3)
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.queryByText(/once the conversation has loaded/)).toBeNull()
    // Now it can go, and the older ones are not taken for it.
    await userEvent.click(screen.getByRole('button', { name: 'Send' }))
    await vi.waitFor(() => expect(m.api.chatSubmit).toHaveBeenCalledTimes(1))
    m.emit('resync')
    await act(() => vi.advanceTimersByTimeAsync(100))
    expect(screen.getByRole('button', { name: 'Remove notes.txt' })).toBeInTheDocument()
    expect(screen.getByRole('textbox')).toHaveValue(text)
  } finally {
    vi.useRealTimers()
  }
})

test('the same words with another file are not this message', async () => {
  const { api, emit } = await lost()
  vi.mocked(api.chatOpen).mockResolvedValue(opened('s1', { rows: [...transcript, { ...OLD, id: 50, content: 'Look at it\n@file:/h/uploads/other.txt' }] }))
  emit('resync')
  await waitFor(() => expect(screen.getByRole('textbox')).toHaveValue('Look at it'))
  expect(screen.getByRole('button', { name: 'Remove notes.txt' })).toBeInTheDocument()
})

test('refused first, then sent with the answer lost: one message in the conversation is enough', async () => {
  const chatSubmit = vi.fn().mockRejectedValueOnce(new Error(encodeError('chat.sessionSettling'))).mockRejectedValue(LOST)
  const { api, emit } = await lost({ chatSubmit })
  await userEvent.type(screen.getByRole('textbox'), 'Look at it{Enter}')
  await waitFor(() => expect(chatSubmit).toHaveBeenCalledTimes(2))
  vi.mocked(api.chatOpen).mockResolvedValue(opened('s1', { rows: SHOWN }))
  emit('resync')
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Remove notes.txt' })).toBeNull())
  expect(screen.getByRole('textbox')).toHaveValue('')
})

test('lost twice: one message in the conversation settles both', async () => {
  const { api, emit } = await lost({ chatSubmit: vi.fn().mockRejectedValue(LOST) })
  await userEvent.type(screen.getByRole('textbox'), 'Look at it{Enter}')
  await waitFor(() => expect(api.chatSubmit).toHaveBeenCalledTimes(2))
  vi.mocked(api.chatOpen).mockResolvedValue(opened('s1', { rows: SHOWN }))
  emit('resync')
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Remove notes.txt' })).toBeNull())
  await act(async () => {})
  expect(screen.getByRole('textbox')).toHaveValue('')
})

const takeOff = () => userEvent.click(screen.getByRole('button', { name: 'Remove notes.txt' }))
const turn = async (emit: (type: string, payload?: Record<string, unknown>) => void) => {
  emit('message.start')
  emit('message.complete', { text: 'a' })
  await act(async () => {})
}

test('its chip was taken off and it never arrived: the text comes back, once', async () => {
  const { api, emit } = await lost()
  await takeOff()
  expect(screen.getByRole('textbox')).toHaveValue('')
  emit('resync')
  await waitFor(() => expect(screen.getByRole('textbox')).toHaveValue('Look at it'))
  expect(screen.queryByRole('button', { name: 'Remove notes.txt' })).toBeNull()
  await userEvent.clear(screen.getByRole('textbox'))
  emit('resync')
  await waitFor(() => expect(api.chatOpen).toHaveBeenCalledTimes(3))
  await act(async () => {})
  expect(screen.getByRole('textbox')).toHaveValue('')
})

test('its chip was taken off, and what was typed since stays beside the text that comes back', async () => {
  const { emit } = await lost()
  await takeOff()
  await userEvent.type(screen.getByRole('textbox'), 'Something new')
  emit('resync')
  await waitFor(() => expect(screen.getByRole('textbox')).toHaveValue('Look at it\n\nSomething new'))
})

test('its chip was taken off, but it had arrived: the text does not come back', async () => {
  const { api, emit } = await lost()
  await takeOff()
  vi.mocked(api.chatOpen).mockResolvedValue(opened('s1', { rows: SHOWN }))
  emit('resync')
  await waitFor(() => expect(api.chatOpen).toHaveBeenCalledTimes(2))
  await act(async () => {})
  expect(screen.getByRole('textbox')).toHaveValue('')
})

test('its chip was taken off and the same words went out without the file: they do not come back', async () => {
  const { api, emit } = await lost()
  await takeOff()
  await userEvent.type(screen.getByRole('textbox'), 'Look at it{Enter}')
  await waitFor(() => expect(api.chatSubmit).toHaveBeenCalledTimes(2))
  emit('message.complete', { text: 'ok' })
  vi.mocked(api.chatOpen).mockResolvedValue(opened('s1', { rows: [...transcript, { ...OLD, id: 50 }] }))
  emit('resync')
  await act(async () => {})
  await act(async () => {})
  expect(screen.getByRole('textbox')).toHaveValue('')
})

test('once its chip was taken off the conversation is looked at once more, not after each turn', async () => {
  const { api, emit } = await lost()
  await takeOff()
  await turn(emit)
  await waitFor(() => expect(screen.getByRole('textbox')).toHaveValue('Look at it'))
  await turn(emit)
  await turn(emit)
  expect(api.chatOpen).toHaveBeenCalledTimes(2)
  expect(api.chatForgetFile).not.toHaveBeenCalled()
})

test('a message of files only has no text to wait for', async () => {
  const { api, emit } = await mount({ chatSubmit: vi.fn().mockRejectedValue(LOST) })
  await pick()
  await screen.findByRole('button', { name: 'Remove notes.txt' })
  await userEvent.click(screen.getByRole('button', { name: 'Send' }))
  await screen.findByRole('alert')
  await takeOff()
  await turn(emit)
  expect(api.chatOpen).toHaveBeenCalledTimes(1)
})

test('lost twice, and the conversation shows one before the second answer is lost: the text does not come back', async () => {
  const { api } = await lost({ chatSubmit: vi.fn().mockRejectedValue(LOST) })
  vi.mocked(api.chatOpen).mockResolvedValue(opened('s1', { rows: SHOWN }))
  await userEvent.type(screen.getByRole('textbox'), 'Look at it{Enter}')
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Remove notes.txt' })).toBeNull())
  await act(() => new Promise<void>((done) => setTimeout(done, 100)))
  expect(screen.getByRole('textbox')).toHaveValue('')
})

test('when looking again fails, it is tried until it works', async () => {
  const { api, emit } = await lost()
  vi.useFakeTimers()
  try {
    vi.mocked(api.chatOpen).mockRejectedValueOnce(new Error('off'))
    emit('resync')
    await act(() => vi.advanceTimersByTimeAsync(1000))
    expect(screen.getByRole('textbox')).toHaveValue('')
    vi.mocked(api.chatOpen).mockResolvedValue(opened('s1', { rows: SHOWN }))
    await act(() => vi.advanceTimersByTimeAsync(5000))
    expect(screen.queryByRole('button', { name: 'Remove notes.txt' })).toBeNull()
    expect(api.chatOpen).toHaveBeenCalledTimes(3)
  } finally {
    vi.useRealTimers()
  }
})

test('a missing file is attached again one for one, and its chip goes only once that worked', async () => {
  const gone = new Error(encodeError('chat.attachedGone', { name: 'notes.txt, notes.txt', file: '1-notes.txt/2-notes.txt' }))
  let n = 0
  const { api } = await mount({ chatSubmit: vi.fn().mockRejectedValue(gone), chatUploadFile: vi.fn(async (f: File) => ({ path: `/s/${++n}-${f.name}`, size: 1 })) })
  await userEvent.upload(input(), [new File(['a'], 'notes.txt'), new File(['b'], 'notes.txt')])
  await waitFor(() => expect(screen.getAllByRole('button', { name: 'Remove notes.txt' })).toHaveLength(2))
  await userEvent.type(screen.getByRole('textbox'), 'Look{Enter}')
  await waitFor(() => expect(screen.getAllByText('Attach again')).toHaveLength(2))
  vi.mocked(api.chatUploadFile).mockRejectedValueOnce(new Error('no'))
  await pick()
  expect(await screen.findByText(/failed/i)).toBeInTheDocument()
  expect(screen.getAllByText('Attach again')).toHaveLength(2)
  await pick()
  await waitFor(() => expect(screen.getAllByText('Attach again')).toHaveLength(1))
  await pick()
  await waitFor(() => expect(screen.queryByText('Attach again')).toBeNull())
  expect(screen.getAllByRole('button', { name: 'Remove notes.txt' })).toHaveLength(2)
})
