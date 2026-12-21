import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { questionId, type AskInfo, type InboxItem } from '../../shared/inbox'
import type { NissoApi } from '../../shared/ipc'
import { mockChatApi, opened } from '../chat/testApi'
import { QuestionCard } from './QuestionCard'

const askItem = (ask: Partial<AskInfo> = {}): InboxItem => ({
  key: 'ask:alfa:t1', kind: 'ask', title: 'English too?', who: 'alfa', at: 100,
  ask: { askId: 'a1', question: 'English too?', why: 'no language was given', expectsAnswer: true, profile: 'alfa', taskId: 't1', options: [{ label: 'Both' }, { label: 'Hungarian', recommended: true }], ...ask } as AskInfo
})

function setup(extra: Record<string, unknown> = {}) {
  const chat = mockChatApi()
  const api = Object.assign(chat.api, {
    inboxTalk: vi.fn(async (): Promise<{ storedId: string; profile: string } | null> => ({ storedId: 's1', profile: 'default' })),
    inboxSay: vi.fn(async () => ({ storedId: 's1', profile: 'default' })),
    inboxAnswerAsk: vi.fn(async () => {}),
    inboxAnswerBlocked: vi.fn(async () => {}),
    ...extra
  })
  window.nisso = api as unknown as NissoApi
  return { ...chat, api }
}
const card = (item: InboxItem, props: Partial<Parameters<typeof QuestionCard>[0]> = {}) => (
  <QuestionCard item={item} title={item.title} question={item.ask?.question ?? item.title} nameOf={(p) => (p === 'default' ? 'Nisso' : 'Alfa')} onDone={() => {}} {...props} />
)
// Each test is a while after the one before: a decision made there must not count as the first half of a double click here.
const realNow = performance.now.bind(performance)
let ahead = 0
beforeEach(() => {
  ahead += 1000
  vi.spyOn(performance, 'now').mockImplementation(() => realNow() + ahead)
})
afterEach(() => void vi.mocked(performance.now).mockRestore())

const none = { inboxTalk: vi.fn(async () => null) }
const WRITE = 'Write, or ask back…'
const loaded = () => screen.findByText('Sum up the report!')

test('question, why, what happens until then, the options with the recommended one first, the conversation; opening decides and sends nothing', async () => {
  const { api } = setup()
  const { container } = render(card(askItem()))
  await loaded()
  const text = container.textContent ?? ''
  const order = ['English too?', 'Why it asks', 'no language was given', 'Until you decide', 'The task waits.', 'Hungarian (recommended)', 'Both', 'Discussion – Nisso', 'Sum up the report!']
  expect(order.map((s) => text.indexOf(s))).toEqual([...order.map((s) => text.indexOf(s))].sort((a, b) => a - b))
  expect(order.every((s) => text.includes(s))).toBe(true)
  expect(api.inboxTalk).toHaveBeenCalledWith('ask:alfa:t1')
  for (const fn of [api.inboxSay, api.inboxAnswerAsk, api.inboxAnswerBlocked, api.chatSubmit]) expect(fn).not.toHaveBeenCalled()
  // Read first: nothing takes the focus.
  expect(document.body).toHaveFocus()
})

test('an older question without a reason or a task has no empty rows', async () => {
  setup(none)
  render(card(askItem({ why: undefined, taskId: undefined, options: undefined })))
  await screen.findByRole('textbox', { name: WRITE })
  expect(screen.queryByText('Why it asks')).toBeNull()
  expect(screen.queryByText('Until you decide')).toBeNull()
  expect(screen.queryByRole('group', { name: 'Your decision' })).toBeNull()
})

test('a button decides once, also on a double click; disabled meanwhile, gone afterwards', async () => {
  let done: () => void = () => {}
  const { api } = setup({ inboxAnswerAsk: vi.fn(() => new Promise<void>((r) => (done = r))) })
  const onDone = vi.fn()
  render(card(askItem(), { onDone }))
  const button = screen.getByRole('button', { name: 'Hungarian (recommended)' })
  // Both before the next render.
  act(() => {
    button.click()
    button.click()
  })
  expect(api.inboxAnswerAsk).toHaveBeenCalledTimes(1)
  expect(api.inboxAnswerAsk).toHaveBeenCalledWith('ask:alfa:t1', 'Hungarian', 'a1')
  for (const b of within(screen.getByRole('group', { name: 'Your decision' })).getAllByRole('button')) expect(b).toBeDisabled()
  await act(async () => done())
  expect(screen.queryByRole('group', { name: 'Your decision' })).toBeNull()
  expect(onDone).toHaveBeenCalledTimes(1)
  expect(api.inboxSay).not.toHaveBeenCalled()
})

test('the second half of a double click does not decide the question that came in its place', async () => {
  const { api } = setup(none)
  const { rerender } = render(card(askItem({ askId: 'first' })))
  await userEvent.click(screen.getByRole('button', { name: 'Both' }))
  rerender(card(askItem({ askId: 'second' })))
  await userEvent.click(screen.getByRole('button', { name: 'Both' }))
  expect(api.inboxAnswerAsk).toHaveBeenCalledTimes(1)
  ahead += 1000
  fireEvent.click(screen.getByRole('button', { name: 'Both' }))
  await waitFor(() => expect(api.inboxAnswerAsk).toHaveBeenCalledTimes(2))
})

test('a decision that failed says so and can be tried again', async () => {
  const { api } = setup({ ...none, inboxAnswerAsk: vi.fn().mockRejectedValueOnce(new Error('No connection')).mockResolvedValue(undefined) })
  render(card(askItem()))
  await userEvent.click(screen.getByRole('button', { name: 'Both' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('No connection')
  await userEvent.click(screen.getByRole('button', { name: 'Both' }))
  expect(api.inboxAnswerAsk).toHaveBeenCalledTimes(2)
})

test('several choices are ticked, then sent together', async () => {
  const { api } = setup(none)
  render(card(askItem({ multiSelect: true, options: [{ label: 'A' }, { label: 'B' }, { label: 'C' }] })))
  const send = within(screen.getByRole('group', { name: 'Your decision' })).getByRole('button', { name: 'Send' })
  expect(send).toBeDisabled()
  await userEvent.click(screen.getByRole('button', { name: /^C/ }))
  await userEvent.click(screen.getByRole('button', { name: /^A/ }))
  expect(api.inboxAnswerAsk).not.toHaveBeenCalled()
  await userEvent.click(send)
  expect(api.inboxAnswerAsk).toHaveBeenCalledWith('ask:alfa:t1', 'A, C', 'a1')
})

test('writing in the conversation goes through inboxSay and decides nothing', async () => {
  const { api } = setup()
  render(card(askItem()))
  await loaded()
  await userEvent.type(screen.getByRole('textbox', { name: WRITE }), 'Why?{Enter}')
  expect(api.inboxSay).toHaveBeenCalledWith('ask:alfa:t1', 'Why?', undefined, 'a1')
  expect((await screen.findByText('Why?')).closest('.msg-user')).not.toBeNull()
  for (const fn of [api.chatSubmit, api.inboxAnswerAsk, api.inboxAnswerBlocked]) expect(fn).not.toHaveBeenCalled()
  expect(screen.getByRole('button', { name: 'Both' })).toBeEnabled()
})

test('no conversation yet: a field, then the conversation that the first message started, with the focus', async () => {
  const { api } = setup({ ...none, inboxSay: vi.fn(async () => ({ storedId: 'new', profile: 'alfa' })) })
  const onKeep = vi.fn()
  render(card(askItem(), { onKeep }))
  const field = await screen.findByRole('textbox', { name: WRITE })
  expect(api.chatOpen).not.toHaveBeenCalled()
  expect(onKeep).not.toHaveBeenCalledWith(true)
  await userEvent.type(field, 'one{Shift>}{Enter}{/Shift}two')
  fireEvent.keyDown(field, { key: 'Enter', isComposing: true })
  expect(api.inboxSay).not.toHaveBeenCalled()
  await userEvent.type(field, '{Enter}')
  expect(api.inboxSay).toHaveBeenCalledWith('ask:alfa:t1', 'one\ntwo', undefined, 'a1')
  await waitFor(() => expect(api.chatOpen).toHaveBeenCalledWith('new', 'alfa'))
  expect(screen.getByRole('region', { name: 'Discussion – Alfa' })).toBeInTheDocument()
  expect(screen.getByRole('textbox', { name: WRITE })).toHaveFocus()
  expect(onKeep).toHaveBeenLastCalledWith(true)
  expect(api.inboxAnswerAsk).not.toHaveBeenCalled()
})

test('a first message that failed stays in the field, with the reason', async () => {
  setup({ ...none, inboxSay: vi.fn(async () => { throw new Error('No connection') }) })
  render(card(askItem()))
  const field = await screen.findByRole('textbox', { name: WRITE })
  await userEvent.type(field, 'Why?{Enter}')
  expect(await screen.findByRole('alert')).toHaveTextContent('No connection')
  expect(field).toHaveValue('Why?')
  expect(field).toHaveFocus()
})

test('a message in the conversation that failed goes back into the composer, with the reason', async () => {
  setup({ inboxSay: vi.fn(async () => { throw new Error('No connection') }) })
  render(card(askItem()))
  await loaded()
  const field = screen.getByRole('textbox', { name: WRITE })
  await userEvent.type(field, 'Why?{Enter}')
  expect(await screen.findByRole('alert')).toHaveTextContent('No connection')
  await waitFor(() => expect(field).toHaveValue('Why?'))
  expect(document.querySelectorAll('.msg-user')).toHaveLength(1)
})

test('a message that had to go into another conversation takes the card there', async () => {
  const { api } = setup({ inboxSay: vi.fn(async () => ({ storedId: 's2', profile: 'alfa' })) })
  api.chatOpen.mockImplementation(async (id: string) =>
    opened(id, { rows: [{ id: 1, role: 'user', content: id === 's2' ? 'In the other one' : 'In the first one', tool_calls: null, tool_name: null, tool_call_id: null, timestamp: 1 }] })
  )
  render(card(askItem()))
  await screen.findByText('In the first one')
  await userEvent.type(screen.getByRole('textbox', { name: WRITE }), 'Why?{Enter}')
  expect(await screen.findByText('In the other one')).toBeInTheDocument()
  expect(api.chatOpen).toHaveBeenLastCalledWith('s2', 'alfa')
  expect(screen.queryByText('In the first one')).toBeNull()
})

test('when the look for the conversation failed it can be repeated, and writing works anyway', async () => {
  const { api } = setup({ inboxTalk: vi.fn().mockRejectedValueOnce(new Error('No connection')).mockResolvedValue({ storedId: 's1', profile: 'default' }) })
  render(card(askItem()))
  expect(await screen.findByRole('alert')).toHaveTextContent('No connection')
  expect(screen.getByRole('textbox', { name: WRITE })).toBeEnabled()
  await userEvent.click(screen.getByRole('button', { name: 'Retry' }))
  await loaded()
  expect(api.inboxTalk).toHaveBeenCalledTimes(2)
})

test('decided in the conversation: the buttons go, the conversation stays and goes on as an ordinary one', async () => {
  const { api } = setup()
  const { rerender } = render(card(askItem()))
  await loaded()
  rerender(card(askItem(), { over: 'You answered' }))
  expect(screen.getByText('You answered')).toBeInTheDocument()
  expect(screen.queryByRole('group', { name: 'Your decision' })).toBeNull()
  expect(screen.queryByText('The task waits.')).toBeNull()
  expect(screen.getByText('Sum up the report!')).toBeInTheDocument()
  expect(api.chatOpen).toHaveBeenCalledTimes(1)
  await userEvent.type(screen.getByRole('textbox'), 'Thanks{Enter}')
  expect(api.chatSubmit).toHaveBeenCalledWith('s1', 'Thanks')
  expect(api.inboxSay).not.toHaveBeenCalled()
})

test('a long question can be scrolled with the keyboard', async () => {
  setup(none)
  render(card(askItem({ question: 'Long. '.repeat(200) })))
  expect(await screen.findByRole('group', { name: 'Question' })).toHaveAttribute('tabindex', '0')
})

/** A promise that the test settles. */
function later<T>() {
  let resolve: (v: T) => void = () => {}
  let reject: (e: Error) => void = () => {}
  const promise = new Promise<T>((a, b) => ((resolve = a), (reject = b)))
  return { promise, resolve, reject }
}
type Ref = { storedId: string; profile: string }

describe('what the owner typed is not lost', () => {
  test('the look for the conversation is repeated: the field stays, and its words go into the conversation found', async () => {
    const again = later<Ref>()
    setup({ inboxTalk: vi.fn().mockRejectedValueOnce(new Error('No connection')).mockReturnValue(again.promise) })
    render(card(askItem()))
    const field = await screen.findByRole('textbox', { name: WRITE })
    await userEvent.type(field, 'Why')
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(screen.getByRole('textbox', { name: WRITE })).toBe(field)
    await userEvent.type(field, ' so?')
    await act(async () => again.resolve({ storedId: 's1', profile: 'default' }))
    await loaded()
    expect(screen.getByRole('textbox', { name: WRITE })).not.toBe(field)
    expect(screen.getByRole('textbox', { name: WRITE })).toHaveValue('Why so?')
    expect(screen.getAllByText('Why so?')).toHaveLength(1)
  })

  test('a first message that fails after a failed look leaves the look to be repeated', async () => {
    setup({ inboxTalk: vi.fn(async () => { throw new Error('No connection') }), inboxSay: vi.fn(async () => { throw new Error('Nor now') }) })
    render(card(askItem()))
    await userEvent.type(await screen.findByRole('textbox', { name: WRITE }), 'Why?{Enter}')
    expect(await screen.findByText('Nor now')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Retry' })).toBeEnabled()
  })

  test('the question closes while the owner types, or while the first message goes and fails: the words stay, with the error', async () => {
    const sent = later<Ref>()
    setup({ ...none, inboxSay: vi.fn(() => sent.promise) })
    const onKeep = vi.fn()
    const { rerender } = render(card(askItem(), { onKeep }))
    await userEvent.type(await screen.findByRole('textbox', { name: WRITE }), 'Why?')
    expect(onKeep).toHaveBeenLastCalledWith(true)
    rerender(card(askItem(), { onKeep, over: 'Closed' }))
    expect(screen.getByText('Why?')).toBeInTheDocument()
    expect(screen.getByText('Not sent:')).toBeInTheDocument()
    rerender(card(askItem(), { onKeep }))
    await userEvent.type(screen.getByRole('textbox', { name: WRITE }), '{Enter}')
    rerender(card(askItem(), { onKeep, over: 'Closed' }))
    expect(screen.getByText('Sending…')).toBeInTheDocument()
    await act(async () => sent.reject(new Error('It is gone')))
    expect(screen.getByText('Why?')).toBeInTheDocument()
    expect(screen.getByText('Not sent:')).toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent('It is gone')
    expect(onKeep).toHaveBeenLastCalledWith(true)
  })

  test('a first message that arrived after the question closed shows in its conversation, and nothing says it was not sent', async () => {
    const sent = later<Ref>()
    setup({ ...none, inboxSay: vi.fn(() => sent.promise) })
    const { rerender } = render(card(askItem()))
    await userEvent.type(await screen.findByRole('textbox', { name: WRITE }), 'Why?{Enter}')
    rerender(card(askItem(), { over: 'Closed' }))
    await act(async () => sent.resolve({ storedId: 's1', profile: 'default' }))
    await loaded()
    expect(screen.queryByText('Not sent:')).toBeNull()
    expect(screen.getByRole('textbox')).toHaveValue('')
  })

  test('refused because a newer question came, whose conversation is not there yet: the words are in the field', async () => {
    const sent = later<Ref>()
    setup({ inboxTalk: vi.fn().mockResolvedValueOnce({ storedId: 's1', profile: 'default' }).mockResolvedValue(null), inboxSay: vi.fn(() => sent.promise) })
    const { rerender } = render(card(askItem()))
    await loaded()
    await userEvent.type(screen.getByRole('textbox', { name: WRITE }), 'Why?{Enter}')
    rerender(card(askItem({ askId: 'a2', question: 'Another one?' })))
    await waitFor(() => expect(screen.queryByText('Sum up the report!')).toBeNull())
    await act(async () => sent.reject(new Error('It is gone')))
    expect(screen.getByRole('textbox', { name: WRITE })).toHaveValue('Why?')
    expect(screen.getByRole('alert')).toHaveTextContent('It is gone')
  })

  test('typed while a message moves the card to another conversation', async () => {
    const sent = later<Ref>()
    const { api } = setup({ inboxSay: vi.fn(() => sent.promise) })
    render(card(askItem()))
    await loaded()
    const field = screen.getByRole('textbox', { name: WRITE })
    await userEvent.type(field, 'Why?{Enter}')
    await userEvent.type(field, 'And when')
    await act(async () => sent.resolve({ storedId: 's2', profile: 'alfa' }))
    await waitFor(() => expect(api.chatOpen).toHaveBeenLastCalledWith('s2', 'alfa'))
    await loaded()
    expect(screen.getByRole('textbox', { name: WRITE })).toHaveValue('And when')
  })
})

test('what comes late for the question before does not touch the one that is shown now', async () => {
  const sent = later<Ref>()
  const look = later<Ref>()
  const decided = later<void>()
  const onDone = vi.fn()
  const { api } = setup({
    inboxTalk: vi.fn().mockResolvedValueOnce(null).mockReturnValue(look.promise),
    inboxSay: vi.fn(() => sent.promise),
    inboxAnswerAsk: vi.fn(() => decided.promise)
  })
  const { rerender } = render(card(askItem(), { onDone }))
  await userEvent.type(await screen.findByRole('textbox', { name: WRITE }), 'Why?{Enter}')
  await userEvent.click(screen.getByRole('button', { name: 'Both' }))
  rerender(card(askItem({ askId: 'a2', question: 'Another one?' }), { onDone }))
  await act(async () => (sent.resolve({ storedId: 'old', profile: 'alfa' }), decided.resolve()))
  expect(api.chatOpen).not.toHaveBeenCalled()
  expect(onDone).not.toHaveBeenCalled()
  // Its own look still counts.
  await act(async () => look.resolve({ storedId: 's1', profile: 'default' }))
  expect(api.chatOpen).toHaveBeenCalledExactlyOnceWith('s1', 'default')
  await loaded()
  expect(screen.getByRole('button', { name: 'Both' })).toBeEnabled()
})

test('a blocked question is named by its time', async () => {
  const { api } = setup(none)
  const item = { key: 'kanban:main:t1', kind: 'blocked', title: 'Report', summary: 'Which one?', who: 'alfa', at: 42, board: 'main', taskId: 't1', question: true } as InboxItem
  render(card(item))
  await userEvent.type(await screen.findByRole('textbox', { name: WRITE }), 'Why?{Enter}')
  expect(api.inboxSay).toHaveBeenCalledWith(item.key, 'Why?', undefined, questionId(item))
  expect(questionId(item)).toContain('42')
})

test('a task blocked with a long text shows its headline, and the rest folds away', async () => {
  setup(none)
  const reason =
    'ask_owner failed twice ("Looking up the task failed"), so this is the question itself. Daily pack 2026-12-19: tick what can go out. ' +
    'Full texts: ~/Documents/daily/2026-12-19.md. To change something, change it in the file. R1 Reddit r/AI_Agents: undo-based approval line | R2 Reddit r/AI_Agents: rules that stuck.'
  const item: InboxItem = { key: 'kanban:b:t1', kind: 'blocked', title: 'Daily pack', who: 'alfa', at: 100, board: 'b', taskId: 't1', summary: reason }
  const { container } = render(card(item, { question: reason }))
  await screen.findByRole('textbox', { name: WRITE })
  expect(container.querySelector('.qc-q')?.textContent).toBe('Daily pack 2026-12-19: tick what can go out.')
  const rest = container.querySelector('details.qc-rest')
  expect(rest).not.toBeNull()
  expect(rest?.hasAttribute('open')).toBe(false)
  expect(within(rest as HTMLElement).getByText('Details')).toBeInTheDocument()
  expect(rest?.textContent).toContain('ask_owner failed twice')
})

test('a question names where its details are', async () => {
  setup(none)
  render(card(askItem({ details: '~/Documents/daily/2026-12-19.md' })))
  await screen.findByRole('textbox', { name: WRITE })
  expect(screen.getByText('Read more')).toBeInTheDocument()
  expect(screen.getByText('~/Documents/daily/2026-12-19.md')).toBeInTheDocument()
  // A question asked with the tool is short: nothing of it folds away.
  expect(document.querySelector('details.qc-rest')).toBeNull()
})
