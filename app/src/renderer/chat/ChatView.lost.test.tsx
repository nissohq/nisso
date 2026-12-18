// A message whose answer was lost: nobody knows whether it went out, until the conversation was loaded again.
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { encodeError } from '../../shared/i18n/errors'
import { ChatView } from './ChatView'
import { mockChatApi, opened, transcript } from './testApi'
const LOST = new Error(encodeError('chat.unavailable', { mayBeSent: 1 }))
type Row = (typeof transcript)[number]
const OK = { status: 'streaming' }
const row = (id: number, content: string, role = 'user') => ({ id, role, content, tool_calls: null, tool_name: null, tool_call_id: null, timestamp: 1_700_000_100 }) as Row
const F = '\n@file:/h/uploads/web-1-notes.txt'
const box = () => screen.getByRole('textbox') as HTMLTextAreaElement
const tick = () => act(() => new Promise<void>((d) => setTimeout(d, 60)))
const pick = async () => {
  await userEvent.upload(document.querySelector('input[type="file"]') as HTMLInputElement, new File(['abc'], 'notes.txt', { type: 'text/plain' }))
  await screen.findByRole('button', { name: 'Remove notes.txt' })
}
const off = () => userEvent.click(screen.getByRole('button', { name: 'Remove notes.txt' }))
/** In steps: what a step brings about is drawn, and may set the next timer, only at its end. */
const wait = async (seconds: number) => {
  for (let i = 0; i < seconds; i++) await act(() => vi.advanceTimersByTimeAsync(1000))
}
const say = async (t: string) => { await userEvent.type(box(), t + '{Enter}'); await tick() }
async function setup(...answers: unknown[]) {
  const m = mockChatApi()
  const sub = vi.fn()
  for (const a of answers) a === LOST ? sub.mockRejectedValueOnce(a) : sub.mockResolvedValueOnce(a)
  Object.assign(m.api, { chatSubmit: sub })
  render(<ChatView storedId="s1" profile="default" />)
  await tick()
  await pick()
  await say('First words')
  const load = async (rows: Row[], extra = {}) => { vi.mocked(m.api.chatOpen).mockResolvedValue(opened('s1', { rows: [...transcript, ...rows], ...extra })); m.emit('resync'); await tick() }
  const chips = () => screen.queryAllByRole('button', { name: 'Remove notes.txt' }).length
  return { ...m, load, chips, sub }
}

const T = (...rows: Row[]) => opened('s1', { rows: [...transcript, ...rows] })
const next = (m: ReturnType<typeof mockChatApi>, o: ReturnType<typeof opened>) => vi.mocked(m.api.chatOpen).mockResolvedValue(o)
test('two texts with one file, both answers lost, the first arrived: the second comes back', async () => {
  const m = await setup(LOST, LOST); next(m, T(row(5, 'First words' + F)))
  await say('Other words')
  expect(m.api.chatOpen).toHaveBeenCalledTimes(2)
  expect(box().value).toBe('Other words')
})
test('the second arrived and its turn still runs: the first comes back after it', async () => {
  const m = await setup(LOST, LOST); next(m, { ...T(row(5, 'Other words' + F)), running: true })
  await say('Other words')
  next(m, T(row(5, 'Other words' + F), row(6, 'a', 'assistant')))
  m.emit('message.complete', { text: 'a' }); await tick(); await m.load([row(5, 'Other words' + F), row(6, 'a', 'assistant')])
  expect(box().value).toBe('First words')
})
test('the file went out with other words: the first ones come back', async () => {
  const m = await setup(LOST, OK); next(m, T(row(5, 'Other words' + F), row(6, 'a', 'assistant')))
  await say('Other words')
  m.emit('message.complete', { text: 'a' }); await tick()
  await m.load([row(5, 'Other words' + F), row(6, 'a', 'assistant')])
  expect(box().value).toBe('First words')
})
test('without its file, and the same words said in a running turn: not back', async () => {
  const m = await setup(LOST, OK)
  await off(); await say('Hello'); await say('First words')
  expect(m.api.chatSteer).toHaveBeenCalledWith('s1', 'First words')
  next(m, T(row(5, 'Hello'), row(6, 'First words'), row(7, 'a', 'assistant')))
  m.emit('message.complete', { text: 'a' }); await tick()
  expect(box().value).toBe('')
})
test('without its file, the same words again, lost too, but there: not back', async () => {
  const m = await setup(LOST, LOST)
  await off(); next(m, T(row(5, 'First words'), row(6, 'a', 'assistant')))
  await say('First words')
  expect(m.api.chatOpen).toHaveBeenCalledTimes(2)
  expect(box().value).toBe('')
})
for (const chip of ['on', 'off']) test(`lost twice and the first load fails, chip ${chip}: the text comes back once`, async () => {
  const m = await setup(LOST, LOST); vi.mocked(m.api.chatOpen).mockRejectedValue(new Error('x'))
  await say('First words')
  if (chip === 'off') await off()
  await userEvent.type(box(), 'New')
  await m.load([])
  expect(box().value).toBe('First words\n\nNew')
})
for (const chip of ['on', 'off']) test(`loaded in its turn before it was stored, chip ${chip}: not back`, async () => {
  const m = await setup(LOST)
  if (chip === 'off') await off()
  await m.load([], { running: true })
  expect(box().value).toBe('')
  next(m, T(row(5, 'First words' + F), row(6, 'a', 'assistant')))
  m.emit('message.complete', { text: 'a' }); await tick()
  expect(m.api.chatOpen).toHaveBeenCalledTimes(3)
  expect(box().value).toBe('')
})
test('taken off, attached again, lost again, one is there: not back', async () => {
  const m = await setup(LOST, LOST)
  await off(); await pick(); next(m, T(row(5, 'First words' + F)))
  await say('First words')
  expect([box().value, m.chips()]).toEqual(['', 0])
})
test('taken off, and the conversation cannot be loaded: it is not tried for ever', async () => {
  const m = await setup(LOST)
  await off()
  vi.mocked(m.api.chatOpen).mockRejectedValue(new Error('gone'))
  vi.useFakeTimers({ shouldAdvanceTime: true })
  try {
    m.emit('resync')
    await wait(60)
    expect(m.api.chatOpen).toHaveBeenCalledTimes(5)
    // It is still known, for when it can be loaded.
    await m.load([])
    expect(box().value).toBe('First words')
  } finally {
    vi.useRealTimers()
  }
})
test('back in the composer too early, without its file: gone from there once the conversation shows it', async () => {
  const m = await setup(LOST)
  await off()
  await m.load([])
  expect(box().value).toBe('First words')
  await m.load([row(5, 'First words' + F)])
  expect(box().value).toBe('')
})

const REFUSED = new Error(encodeError('chat.sessionSettling'))
test.each(['on', 'off'])('a message that was refused keeps its bubble and its error while another one is waited for, chip %s', async (chip) => {
  const m = await setup(LOST)
  if (chip === 'off') await off()
  m.sub.mockRejectedValueOnce(REFUSED)
  const opens = vi.mocked(m.api.chatOpen).mock.calls.length
  await say('Xylophone')
  expect(m.sub).toHaveBeenCalledTimes(2)
  expect(m.api.chatOpen).toHaveBeenCalledTimes(opens)
  expect(screen.getByText('Xylophone', { ignore: 'textarea' })).toBeInTheDocument()
  // A later load takes the bubble away.
  expect(box().value).toBe('Xylophone')
  expect(screen.getByRole('alert')).toBeInTheDocument()
})
test('two texts without files are lost: both come back', async () => {
  const m = await setup(LOST, LOST)
  await off()
  await say('Xylophone')
  expect(m.api.chatOpen).toHaveBeenCalledTimes(2)
  expect(box().value).toContain('First words')
  expect(box().value).toContain('Xylophone')
})
async function plain(props: Partial<Parameters<typeof ChatView>[0]> = {}, over: Record<string, unknown> = {}, sub = vi.fn().mockRejectedValueOnce(LOST).mockResolvedValue(OK)) {
  const m = mockChatApi()
  Object.assign(m.api, { chatSubmit: sub }, over)
  render(<ChatView storedId="s1" profile="default" {...props} />)
  await tick()
  return { ...m, sub }
}
test('a message without files that did not arrive comes back', async () => {
  const m = await plain()
  await say('Just words')
  m.emit('resync')
  await tick()
  expect(box().value).toBe('Just words')
  await say('')
  expect(m.sub).toHaveBeenCalledTimes(2)
  next(m, T(row(5, 'Just words'), row(6, 'a', 'assistant')))
  m.emit('message.complete', { text: 'a' })
  m.emit('resync')
  await tick()
  expect(box().value).toBe('')
})
test('a message without files that did arrive does not', async () => {
  const m = await plain()
  next(m, T(row(5, 'Just words')))
  await say('Just words')
  m.emit('resync')
  await tick()
  expect(box().value).toBe('')
})
test('the reload after the turn fails once: the text comes back with the next one', async () => {
  const m = await setup(LOST)
  await off()
  await m.load([], { running: true })
  vi.useFakeTimers({ shouldAdvanceTime: true })
  try {
    vi.mocked(m.api.chatOpen).mockRejectedValueOnce(new Error('x')).mockResolvedValue(T())
    m.emit('message.complete', { text: 'a' })
    await wait(7)
    expect(box().value).toBe('First words')
  } finally {
    vi.useRealTimers()
  }
})

test.each([
  ['a space before a line break', 'Hello! {Shift>}{Enter}{/Shift}Look at it'],
  ['a typed @file', 'Look at @file:/x/y.md now'],
  ['nothing but a typed @file', '@file:/x/y.md']
])('it arrived, and the conversation shows it a little differently (%s): not back', async (_n, typed) => {
  const m = await plain()
  await userEvent.type(box(), typed)
  const sent = box().value
  next(m, T(row(5, sent), row(6, 'a', 'assistant')))
  await userEvent.type(box(), '{Enter}')
  m.emit('resync')
  await tick()
  expect(m.sub.mock.calls[0][1]).toBe(sent)
  expect(box().value).toBe('')
})
test('an inbox answer lost while the conversation was not loaded stays in the composer, whatever was said before', async () => {
  const onSend = vi.fn().mockRejectedValue(LOST)
  const m = await plain({ onSend }, { chatOpen: vi.fn().mockRejectedValue(new Error('x')) })
  await say('yes')
  expect(onSend).toHaveBeenCalledTimes(1)
  next(m, T(row(5, 'yes')))
  m.emit('resync')
  await tick()
  expect(box().value).toBe('yes')
})
test('two inbox answers on their way: the file of the one that was lost is not deleted', async () => {
  const ends: { ok: () => void; no: (e: Error) => void }[] = []
  const onSend = vi.fn(() => new Promise<{ storedId: string; profile: string }>((ok, no) => void ends.push({ ok: () => ok({ storedId: 's1', profile: 'default' }), no })))
  const m = await plain({ onSend })
  await say('One')
  await pick()
  await say('Two')
  ends[0].ok()
  await tick()
  ends[1].no(LOST)
  await tick()
  expect(box().value).toBe('Two')
  await off()
  await tick()
  expect(m.api.chatForgetFile).not.toHaveBeenCalled()
})
test('a new conversation whose making was lost: its text comes back once there is one', async () => {
  const m = await plain({ storedId: null }, { chatCreate: vi.fn().mockRejectedValueOnce(LOST).mockResolvedValue(opened('new1')) }, vi.fn().mockResolvedValue(OK))
  await say('Hello')
  expect(m.sub).not.toHaveBeenCalled()
  expect(screen.getByText('Hello')).toBeInTheDocument()
  vi.mocked(m.api.chatOpen).mockResolvedValue(opened('new1', { rows: [row(1, 'Next'), row(2, 'a', 'assistant')] }))
  await say('Next')
  m.emit('message.complete', { text: 'a' }, 'new1')
  await tick()
  expect(box().value).toBe('Hello')
})
test('the answer is lost while the turn runs: said once, and not back', async () => {
  let no = (_e: Error): void => undefined
  const m = await plain({}, {}, vi.fn(() => new Promise((_ok, n) => void (no = n))))
  await say('Run')
  m.emit('message.start')
  m.emit('message.delta', { text: 'I ' })
  no(LOST)
  await tick()
  next(m, T(row(5, 'Run'), row(6, 'I see', 'assistant')))
  m.emit('message.complete', { text: 'I see' })
  await tick()
  expect(box().value).toBe('')
  expect(screen.getAllByText('Run')).toHaveLength(1)
})
test('one lost, one refused beside it: the refused text is not gone after the next turn', async () => {
  const m = await plain({}, {}, vi.fn().mockRejectedValueOnce(LOST).mockRejectedValueOnce(REFUSED).mockResolvedValue(OK))
  vi.mocked(m.api.chatOpen).mockRejectedValue(new Error('x'))
  await say('One')
  await say('Xylophone')
  expect(box().value).toBe('Xylophone')
})
