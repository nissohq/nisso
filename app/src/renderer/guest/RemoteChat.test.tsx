import { act, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { GUEST_WAITING } from '../../shared/chat'
import { ChatView } from '../chat/ChatView'
import { opened } from '../chat/testApi'
import { UNLIMITED } from '../../shared/sharing'
import { BOT, connected, CONN, lent, mockGuest, S1, show } from './testApi'

const input = () => screen.getByRole<HTMLTextAreaElement>('textbox')
const coded = (code: string) => new Error(`Error invoking remote method 'x': Error: ⟦${code}⟧{}`)

async function openIt(list = [connected()], open: Parameters<typeof mockGuest>[1] = {}, storedId: string | null = S1) {
  const m = mockGuest(list, open)
  const v = show(<ChatView storedId={storedId} profile={BOT} />)
  await screen.findByText('Researcher')
  if (storedId) await waitFor(() => expect(m.api.chatOpen).toHaveBeenCalled())
  await act(async () => {})
  return { ...m, ...v }
}

test('whose bot it is, and how much is left of today', async () => {
  await openIt()
  expect(screen.getByRole('heading', { name: 'Researcher' })).toBeInTheDocument()
  expect(screen.getByText("Runs on Oscar's machine")).toBeInTheDocument()
  expect(screen.getByText('12 / 50 messages today')).toBeInTheDocument()
})

test('without a daily limit it only says how many were sent', async () => {
  mockGuest([connected({ bots: [lent({ dailyLimit: UNLIMITED, remaining: UNLIMITED - 37 })] })])
  show(<ChatView storedId={null} profile={BOT} />)
  expect(await screen.findByText('37 messages today')).toBeInTheDocument()
})

test('what a guest may not do is not there', async () => {
  const m = await openIt()
  const names = screen.getAllByRole('button').map((b) => b.getAttribute('aria-label') ?? b.textContent)
  expect(names.join('|')).not.toMatch(/model|panel|column|rename|delete|info/i)
  expect(document.querySelectorAll('.composer-model, .composer-place, .chat-column-btn, .composer-tools')).toHaveLength(0)
  await userEvent.type(input(), '/')
  expect(screen.queryByRole('listbox')).toBeNull()
  // An approval is the owner's, even if one came.
  m.request({ id: 'a', method: 'approval', params: { command: 'rm -rf /' } }, S1)
  m.request({ id: 'b', method: 'sudo', params: {} }, S1)
  expect(document.body.textContent).not.toContain('rm -rf')
  expect(document.querySelector('.request-card')).toBeNull()
  // Nothing was asked of the engine of this machine.
  for (const f of ['chatStatus', 'chatCommands', 'chatUsage', 'botAvatar', 'bots'] as const) expect(m.api[f], f).not.toHaveBeenCalled()
})

test('sends, and a question of the bot can be answered', async () => {
  const m = await openIt()
  await userEvent.type(input(), 'hello{Enter}')
  expect(m.api.chatSubmit).toHaveBeenCalledWith(S1, 'hello')
  m.request({ id: 'q', method: 'clarify', params: { questions: [{ qid: 'q1', question: 'Which one?', choices: ['firstone', 'other'] }] } }, S1)
  await userEvent.click(screen.getByRole('button', { name: 'other' }))
  await userEvent.click(screen.getByRole('button', { name: 'Send the answer' }))
  expect(m.api.chatRespond).toHaveBeenCalledWith('q', { answers: { q1: 'other' }, outcome: 'submitted' })
})

test('waiting for the host, without what for', async () => {
  const m = await openIt([connected()], { waiting: true })
  expect(await screen.findByText('Waiting for Oscar to approve')).toBeInTheDocument()
  m.emit(GUEST_WAITING, { on: false }, S1)
  expect(screen.queryByText('Waiting for Oscar to approve')).toBeNull()
  m.emit(GUEST_WAITING, { on: true }, S1)
  expect(screen.getByText('Waiting for Oscar to approve')).toBeInTheDocument()
})

test('that the host did not answer, until the next message', async () => {
  const m = await openIt()
  const told = () => screen.queryByText(/Oscar didn't answer in time/)
  m.emit(GUEST_WAITING, { on: true }, S1)
  m.emit(GUEST_WAITING, { on: false }, S1)
  expect(told()).toBeNull()
  m.emit(GUEST_WAITING, { on: false, unanswered: true }, S1)
  expect(told()).toBeInTheDocument()
  // What the bot says of it changes nothing.
  m.emit('message.start', {}, S1)
  m.emit('message.complete', { text: 'did not work', status: 'complete' }, S1)
  expect(told()).toBeInTheDocument()
  await userEvent.type(input(), 'ask for it again{Enter}')
  expect(told()).toBeNull()
  m.emit(GUEST_WAITING, { on: false, unanswered: true }, S1)
  m.emit(GUEST_WAITING, { on: true }, S1)
  expect(told()).toBeNull()
})

test('the state of the engine here does not matter', async () => {
  const m = await openIt()
  m.status('off')
  m.status('live')
  m.status('connecting')
  await act(async () => {})
  expect(m.api.chatOpen).toHaveBeenCalledTimes(1)
  expect(document.querySelector('.chat-status')).toBeNull()
  expect(input()).toBeEnabled()
})

describe('a host that cannot be reached', () => {
  test('what is on screen stays, the draft too, and writing is off', async () => {
    const m = await openIt()
    await screen.findByText('Sum up the report!')
    await userEvent.type(input(), 'unfinished sentence')
    m.changed([connected({ state: 'unreachable', lastSeenAt: Date.now() - 20 * 60_000 })])
    expect(screen.getByText('Sum up the report!')).toBeInTheDocument()
    expect(screen.getByText(/Oscar's machine can't be reached\. Last seen: 20 min(utes)? ago\. We'll reconnect by ourselves\./)).toBeInTheDocument()
    expect(input()).toBeDisabled()
    expect(input()).toHaveValue('unfinished sentence')
    expect(input()).toHaveAttribute('placeholder', "You can write again once Oscar's machine can be reached.")
    await userEvent.click(screen.getByRole('button', { name: 'Try now' }))
    expect(m.api.guestRetry).toHaveBeenCalledWith(CONN)
    // Back: it loads again by itself.
    m.changed([connected()])
    m.api.chatOpen.mockResolvedValueOnce(opened(S1, { rows: [{ id: 9, role: 'assistant', content: 'I finished meanwhile.', tool_calls: null, tool_name: null, tool_call_id: null, timestamp: 1 }] }))
    m.emit('resync', {}, S1)
    expect(await screen.findByText('I finished meanwhile.')).toBeInTheDocument()
    expect(input()).toBeEnabled()
    expect(input()).toHaveValue('unfinished sentence')
  })

  test('loading again that fails leaves what is on screen', async () => {
    const m = await openIt()
    await screen.findByText('Sum up the report!')
    m.api.chatOpen.mockRejectedValueOnce(coded('guest.unreachable'))
    m.changed([connected({ state: 'connecting' })])
    m.emit('resync', {}, S1)
    await act(async () => {})
    expect(screen.getByText('Sum up the report!')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).toBeNull() // the line says it already
  })
})

test.each([
  [connected({ state: 'suspended' }), 'Oscar has paused your access.'],
  [connected({ state: 'expired' }), 'Your access has expired. Ask Oscar to extend it.'],
  [connected({ state: 'tooOld' }), /The two machines run different versions of .+\. Update both\./],
  [connected({ bots: [lent({ remaining: 0 })] }), "You've used up today's 50 messages. You can go on tomorrow."],
  [connected({ bots: [lent({ state: 'stopped' })] }), "This bot isn't available on Oscar's machine right now."],
  [connected({ bots: [] }), 'Oscar no longer shares this bot with you.'],
  [connected({ state: 'connecting' }), "Connecting to Oscar's machine…"]
])('says why it cannot be written to: %#', async (c, text) => {
  const m = await openIt()
  await screen.findByText('Sum up the report!')
  m.changed([c])
  expect(screen.getByText(text)).toBeInTheDocument()
  expect(input()).toBeDisabled()
  expect(screen.getByText('Sum up the report!')).toBeInTheDocument()
})

test('the access ended', async () => {
  const m = await openIt()
  m.changed([connected({ state: 'ended' })])
  expect(screen.getByRole('heading', { name: "You can no longer reach Oscar's bots" })).toBeInTheDocument()
  // It is not known which: the host took it back, or this machine cannot open it any more.
  expect(screen.getByText(/or this computer can no longer open it/)).toBeInTheDocument()
  expect(screen.queryByRole('textbox')).toBeNull()
  await userEvent.click(screen.getByRole('button', { name: 'Remove' }))
  expect(m.api.guestForget).not.toHaveBeenCalled()
  const dialog = screen.getByRole('dialog')
  expect(dialog).toHaveTextContent("Oscar's bots disappear from here.")
  await userEvent.click(within(dialog).getByRole('button', { name: 'Remove' }))
  expect(m.api.guestForget).toHaveBeenCalledWith(CONN)
})

test('a connection that is no longer there', async () => {
  const m = await openIt()
  m.changed([])
  expect(screen.getByRole('heading', { name: 'This connection is no longer there' })).toBeInTheDocument()
})

test.each([
  'refused', 'suspended', 'expired', 'notReady', 'limit', 'badText', 'tooBig', 'readOnlyFolder', 'oldConversation', 'notFound', 'busy', 'failed', 'protocol', 'unreachable', 'badAnswer'
])('%s comes in words, and the text goes back where it was written', async (code) => {
  const m = await openIt()
  m.api.chatSubmit.mockRejectedValueOnce(coded(`guest.${code}`))
  await userEvent.type(input(), 'hello{Enter}')
  const alert = await screen.findByRole('alert')
  expect(alert.textContent).toMatch(/^[A-Z][^{}⟦]{10,}$/)
  await waitFor(() => expect(input()).toHaveValue('hello'))
  expect(document.querySelectorAll('.msg-user')).toHaveLength(1) // the one of the history
})

describe('what could not be sent, while something else was written', () => {
  /** `send` fails when it is told to. */
  function slow(f: ReturnType<typeof vi.fn>) {
    let fail = (_: Error): void => {}
    f.mockReturnValueOnce(new Promise((_r, no) => (fail = no)))
    return () => act(async () => fail(coded('guest.busy')))
  }
  const unsent = () => within(screen.getByRole('group', { name: 'Not sent' }))

  test('stays to be seen, and can be sent again', async () => {
    const m = await openIt()
    const fail = slow(m.api.chatSubmit)
    await userEvent.type(input(), 'first{Enter}')
    await userEvent.type(input(), 'second')
    await fail()
    expect(input()).toHaveValue('second')
    expect(unsent().getByText('first')).toBeInTheDocument()
    await userEvent.click(unsent().getByRole('button', { name: 'Try again' }))
    expect(m.api.chatSubmit).toHaveBeenLastCalledWith(S1, 'first')
    await waitFor(() => expect(screen.queryByRole('group', { name: 'Not sent' })).toBeNull())
    expect(input()).toHaveValue('second')
  })

  test('again and again, until it is thrown away', async () => {
    const m = await openIt()
    const fail = slow(m.api.chatSubmit)
    await userEvent.type(input(), 'first{Enter}')
    await userEvent.type(input(), 'second')
    await fail()
    m.api.chatSubmit.mockRejectedValueOnce(coded('guest.busy'))
    await userEvent.click(unsent().getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(unsent().getByText('first')).toBeInTheDocument())
    await userEvent.click(unsent().getByRole('button', { name: 'Delete' }))
    expect(screen.queryByRole('group', { name: 'Not sent' })).toBeNull()
  })

  describe('and the host had it after all', () => {
    const r = (id: number, content: string) => ({ id, role: 'user', content, tool_calls: null, tool_name: null, tool_call_id: null, timestamp: 1 })
    async function lost(now: string[]) {
      const m = await openIt([connected()], { rows: [r(1, 'first')] })
      const fail = slow(m.api.chatSubmit)
      await userEvent.type(input(), 'first{Enter}')
      await userEvent.type(input(), 'second')
      await fail()
      expect(unsent().getByText('first')).toBeInTheDocument()
      m.api.chatOpen.mockResolvedValueOnce({ storedId: S1, profile: BOT, title: null, rows: now.map((t, i) => r(i + 1, t)), hasOlder: false, running: false, readOnly: false, pending: [] })
      await act(async () => m.emit('resync', {}, S1))
      await waitFor(() => expect(m.api.chatOpen).toHaveBeenCalledTimes(2))
      await act(async () => {})
      return m
    }

    test('it leaves the list once the conversation shows it', async () => {
      await lost(['first', 'first'])
      expect(screen.queryByRole('group', { name: 'Not sent' })).toBeNull()
      expect(input()).toHaveValue('second')
    })

    test('but not for the same words said before', async () => {
      await lost(['first', 'else'])
      expect(unsent().getByText('first')).toBeInTheDocument()
      await userEvent.click(unsent().getByRole('button', { name: 'Delete' }))
    })
  })

  test('a message into a running turn too', async () => {
    const m = await openIt([connected()], { running: true })
    const fail = slow(m.api.chatSteer)
    await userEvent.type(input(), 'quickly{Enter}')
    await userEvent.type(input(), 'else')
    await fail()
    expect(unsent().getByText('quickly')).toBeInTheDocument()
    m.api.chatSteer.mockResolvedValueOnce({ status: 'queued' })
    await userEvent.click(unsent().getByRole('button', { name: 'Try again' }))
    expect(m.api.chatSteer).toHaveBeenLastCalledWith(S1, 'quickly')
  })

  test("a shared bot takes larger files than one's own, up to the limit of the sharing", async () => {
    const m = await openIt()
    const sized = (name: string, mb: number) => Object.defineProperty(new File(['x'], name), 'size', { value: mb * 1024 * 1024 })
    await userEvent.upload(document.querySelector<HTMLInputElement>('input[type=file]')!, [sized('a.mov', 25), sized('b.mov', 26)])
    expect(await screen.findByText(/b\.mov.*25 MB at most/)).toBeInTheDocument()
    expect(m.api.chatUpload.mock.calls.map((c: unknown[]) => c[1])).toEqual(['a.mov'])
  })

  test('also when the conversation was closed meanwhile; with its files', async () => {
    const m = await openIt()
    m.api.chatUpload.mockResolvedValueOnce({ path: 'feltoltes/a.txt', size: 1 })
    await userEvent.upload(document.querySelector<HTMLInputElement>('input[type=file]')!, new File(['x'], 'a.txt'))
    const fail = slow(m.api.chatSubmit)
    await userEvent.type(input(), 'look{Enter}')
    m.unmount()
    await fail()
    show(<ChatView storedId={S1} profile={BOT} />)
    expect(await screen.findByText('look')).toBeInTheDocument()
    expect(unsent().getByText('a.txt')).toBeInTheDocument()
    await waitFor(() => expect(unsent().getByRole('button', { name: 'Try again' })).toBeEnabled())
    await userEvent.click(unsent().getByRole('button', { name: 'Try again' }))
    expect(m.api.chatSubmit).toHaveBeenLastCalledWith(S1, 'look', ['feltoltes/a.txt'])
  })

  test('waits while the host is away', async () => {
    const m = await openIt()
    const fail = slow(m.api.chatSubmit)
    await userEvent.type(input(), 'first{Enter}')
    await userEvent.type(input(), 'second')
    await fail()
    m.changed([connected({ state: 'unreachable' })])
    expect(unsent().getByText('first')).toBeInTheDocument()
    expect(unsent().getByRole('button', { name: 'Try again' })).toBeDisabled()
    await userEvent.click(unsent().getByRole('button', { name: 'Delete' }))
  })
})

describe('a quota that is used up', () => {
  const none = connected({ bots: [lent({ remaining: 0 })] })
  afterEach(() => void vi.useRealTimers())

  test('is asked about again: now and then, when the window is looked at, after midnight, and by hand', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'Date'], now: new Date(2026, 11, 11, 23, 59, 0), shouldAdvanceTime: true })
    const m = mockGuest([none])
    const v = show(<ChatView storedId={S1} profile={BOT} />)
    await vi.waitFor(() => expect(screen.getByText(/used up/i)).toBeInTheDocument())
    const n = () => m.api.guestRetry.mock.calls.length
    m.api.guestRetry.mockClear()
    act(() => void window.dispatchEvent(new Event('focus')))
    expect(n()).toBe(1)
    act(() => void vi.advanceTimersByTime(70_000)) // past midnight
    expect(n()).toBe(2)
    act(() => void vi.advanceTimersByTime(10 * 60_000))
    expect(n()).toBeGreaterThanOrEqual(4)
    m.api.guestRetry.mockClear()
    act(() => screen.getByRole('button', { name: 'Try now' }).click())
    expect(m.api.guestRetry).toHaveBeenCalledWith(CONN)
    // It is back: nothing more is asked.
    m.changed([connected()])
    m.api.guestRetry.mockClear()
    act(() => void vi.advanceTimersByTime(60 * 60_000))
    act(() => void window.dispatchEvent(new Event('focus')))
    expect(n()).toBe(0)
    v.unmount()
  })

  test('older messages can be read, and a question answered', async () => {
    const m = await openIt([none], { hasOlder: true })
    expect(screen.getByRole('button', { name: /arlier/ })).toBeEnabled()
    m.request({ id: 'q', method: 'clarify', params: { questions: [{ qid: 'q1', question: 'Which one?', choices: ['firstone'] }] } }, S1)
    expect(screen.getByRole('button', { name: 'firstone' })).toBeEnabled()
  })
})

test('a question waits while the host is away, and says why it could not be answered', async () => {
  const m = await openIt()
  m.request({ id: 'q', method: 'clarify', params: { questions: [{ qid: 'q1', question: 'Which one?', choices: ['firstone'] }] } }, S1)
  await userEvent.click(screen.getByRole('button', { name: 'firstone' }))
  m.api.chatRespond.mockRejectedValueOnce(coded('guest.busy'))
  await userEvent.click(screen.getByRole('button', { name: 'Send the answer' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('The other machine is busy right now.')
  m.changed([connected({ state: 'unreachable' })])
  expect(screen.getByRole('alert')).toHaveTextContent('The other machine is busy right now.')
  for (const name of ['firstone', 'Send the answer', 'Skip']) expect(screen.getByRole('button', { name })).toBeDisabled()
})

test('read-only for another reason than old rules says nothing of rules', async () => {
  await openIt([connected()], { readOnly: 'elsewhere' })
  expect(await screen.findByText('You can only read this conversation now.')).toBeInTheDocument()
  expect(document.body.textContent).not.toContain('rule')
})

test('that the host can read it stands by the composer all the time', async () => {
  const m = await openIt()
  expect(screen.getByText('Oscar can read this conversation.')).toBeInTheDocument()
  m.changed([connected({ state: 'unreachable' })])
  expect(screen.getByText('Oscar can read this conversation.')).toBeInTheDocument()
})

test('an old conversation can be read, and a new one begun', async () => {
  const m = await openIt([connected()], { readOnly: 'oldRules' })
  await userEvent.click(await screen.findByRole('button', { name: 'New conversation' }))
  expect(m.nav.openSession).toHaveBeenCalledWith('', BOT, undefined)
})

test('a new conversation begins with the first message', async () => {
  const m = await openIt([connected()], {}, null)
  m.api.chatCreate.mockResolvedValue(opened(S1))
  await userEvent.type(input(), 'hello{Enter}')
  expect(m.api.chatCreate).toHaveBeenCalledWith(BOT, undefined, undefined)
  await waitFor(() => expect(m.api.chatSubmit).toHaveBeenCalledWith(S1, 'hello'))
})

describe('files', () => {
  test('can be sent only to a folder that may be written', async () => {
    const m = await openIt()
    const up = (): HTMLInputElement | null => document.querySelector('input[type=file]')
    await userEvent.upload(up()!, new File(['x'], 'a.txt'))
    expect(m.api.chatUpload).toHaveBeenCalledWith(expect.any(Uint8Array), 'a.txt', BOT)
    m.changed([connected({ bots: [lent({}, { folder: { name: 'common', write: false } })] })])
    expect(up()).toBeNull()
    m.changed([connected({ bots: [lent({}, { folder: null })] })])
    expect(up()).toBeNull()
  })

  const answer = { rows: [{ id: 1, role: 'assistant', content: 'Done: `report/Éves.pdf`', tool_calls: null, tool_name: null, tool_call_id: null, timestamp: 1 }] }

  test('that an answer names can be saved here', async () => {
    const m = await openIt([connected()], answer)
    const b = await screen.findByRole('button', { name: 'Download Éves.pdf' })
    await userEvent.click(b)
    expect(m.api.guestDownload).toHaveBeenCalledWith(BOT, 'report/Éves.pdf')
    expect(await screen.findByText('Downloaded')).toBeInTheDocument()
    m.api.guestDownload.mockRejectedValueOnce(coded('guest.notFound'))
    await userEvent.click(b)
    expect(await screen.findByText('This is no longer on the other machine.')).toBeInTheDocument()
    m.api.guestDownload.mockResolvedValueOnce(null) // the dialog was cancelled
    await userEvent.click(b)
    await waitFor(() => expect(screen.queryByText('This is no longer on the other machine.')).toBeNull())
    expect(screen.queryByText('Downloaded')).toBeNull()
  })

  test('not without a folder', async () => {
    await openIt([connected({ bots: [lent({}, { folder: null })] })], answer)
    expect(await screen.findByText('report/Éves.pdf')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Download/ })).toBeNull()
  })
})
