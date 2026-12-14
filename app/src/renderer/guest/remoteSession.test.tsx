import { act, renderHook, waitFor } from '@testing-library/react'
import type { StoredRow } from '../../shared/chat'
import { remoteBot, remoteSession } from '../../shared/sharing-guest'
import { mockChatApi, opened } from '../chat/testApi'
import { useChatSession } from '../chat/useChatSession'

const CONN = '0123456789abcdef'
const BOT = remoteBot(CONN, 'aaaa000000000001')
const S1 = remoteSession(CONN, 's1')
const row = (id: number, role: string, content: string): StoredRow => ({ id, role, content, tool_calls: null, tool_name: null, tool_call_id: null, timestamp: 1_700_000_000 + id })
const before = [row(1, 'user', 'yes'), row(2, 'assistant', 'good')]

async function openIt(rows = before) {
  const m = mockChatApi({ rows })
  const r = renderHook(() => useChatSession(S1, BOT))
  await waitFor(() => expect(r.result.current.loading).toBe(false))
  return { ...m, r, texts: () => r.result.current.messages.filter((x) => x.role === 'user').map((x) => (x.parts[0] as { text: string }).text) }
}

/** The answer to `chatSubmit` comes when it is told to. */
function slowSubmit(m: { api: { chatSubmit: ReturnType<typeof vi.fn> } }) {
  let resolve = (_: { status: string }): void => {}
  m.api.chatSubmit.mockReturnValue(new Promise((r) => (resolve = r)))
  return { resolve: (v: { status: string }) => resolve(v) }
}

test('loading again closes the view first, so that main counts it once', async () => {
  const m = await openIt()
  m.emit('resync', {}, S1)
  await waitFor(() => expect(m.api.chatOpen).toHaveBeenCalledTimes(2))
  expect(m.api.chatClose).toHaveBeenCalledTimes(1)
  expect(m.api.chatClose.mock.invocationCallOrder[0]).toBeLessThan(m.api.chatOpen.mock.invocationCallOrder[1])
})

test('a conversation of a bot of this machine is not closed for it', async () => {
  const m = mockChatApi()
  renderHook(() => useChatSession('s1', 'default'))
  await waitFor(() => expect(m.api.chatOpen).toHaveBeenCalled())
  await act(async () => {})
  m.emit('resync')
  await waitFor(() => expect(m.api.chatOpen).toHaveBeenCalledTimes(2))
  expect(m.api.chatClose).not.toHaveBeenCalled()
})

test('a message that is delivered only after a reconnect keeps its bubble', async () => {
  const m = await openIt()
  const p = slowSubmit(m)
  let sent: Promise<boolean>
  act(() => void (sent = m.r.result.current.send('yes')))
  expect(m.texts()).toEqual(['yes', 'yes'])
  m.emit('resync', {}, S1)
  await waitFor(() => expect(m.api.chatOpen).toHaveBeenCalledTimes(2))
  await waitFor(() => expect(m.texts()).toEqual(['yes', 'yes']))
  await act(async () => {
    p.resolve({ status: 'streaming' })
    await sent
  })
  m.emit('message.delta', { text: 'OK' }, S1)
  expect(m.r.result.current.messages).toHaveLength(4)
  expect(m.r.result.current.isRunning).toBe(true)
})

test('one that had arrived after all is there once', async () => {
  const m = await openIt()
  slowSubmit(m)
  act(() => void m.r.result.current.send('done?'))
  m.api.chatOpen.mockResolvedValue(opened(S1, { rows: [...before, row(3, 'user', 'done?')], running: true }))
  m.emit('resync', {}, S1)
  await waitFor(() => expect(m.r.result.current.messages.some((x) => x.id === 'row:3')).toBe(true))
  expect(m.texts()).toEqual(['yes', 'done?'])
})

/** The answer to the next `chatOpen` comes when it is told to. */
function slowOpen(m: { api: { chatOpen: ReturnType<typeof vi.fn> } }) {
  let resolve = (_: unknown): void => {}
  m.api.chatOpen.mockReturnValueOnce(new Promise((r) => (resolve = r)))
  return { resolve: (v: unknown) => resolve(v) }
}

describe('a message that arrives while the conversation loads again', () => {
  test('keeps its bubble, also when its delivery is known first', async () => {
    const m = await openIt()
    const p = slowSubmit(m)
    let sent: Promise<boolean>
    act(() => void (sent = m.r.result.current.send('done?')))
    const load = slowOpen(m)
    m.emit('resync', {}, S1)
    await waitFor(() => expect(m.api.chatOpen).toHaveBeenCalledTimes(2))
    await act(async () => {
      p.resolve({ status: 'streaming' })
      await sent
    })
    await act(async () => load.resolve(opened(S1, { rows: before })))
    expect(m.texts()).toEqual(['yes', 'done?'])
    // A load that begins now knows better.
    m.api.chatOpen.mockResolvedValueOnce(opened(S1, { rows: before }))
    m.emit('resync', {}, S1)
    await waitFor(() => expect(m.texts()).toEqual(['yes']))
  })

  test('one that fails does not lose it', async () => {
    const m = await openIt()
    const p = slowSubmit(m)
    let sent: Promise<boolean>
    act(() => void (sent = m.r.result.current.send('done?')))
    const load = slowOpen(m)
    m.emit('resync', {}, S1)
    await act(async () => {
      p.resolve({ status: 'streaming' })
      await sent
    })
    await act(async () => load.resolve(Promise.reject(new Error('x'))))
    expect(m.texts()).toEqual(['yes', 'done?'])
  })

  test('its whole answer may come meanwhile too', async () => {
    const m = await openIt()
    const p = slowSubmit(m)
    let sent: Promise<boolean>
    act(() => void (sent = m.r.result.current.send('done?')))
    const load = slowOpen(m)
    m.emit('resync', {}, S1)
    m.emit('message.complete', { text: 'old' }, S1) // of the turn before
    m.emit('message.start', {}, S1)
    m.emit('message.complete', { text: 'Done.' }, S1)
    await act(async () => {
      p.resolve({ status: 'streaming' })
      await sent
    })
    await act(async () => load.resolve(opened(S1, { rows: before })))
    expect(m.r.result.current.isRunning).toBe(false)
    expect(JSON.stringify(m.r.result.current.messages.at(-1)?.parts)).toContain('Done.')
  })
})

describe('a message into a running turn that fails', () => {
  const running = [...before, row(3, 'user', 'get going')]
  async function failing(reload: 'before' | 'during' | 'none', runs = true) {
    const m = await openIt()
    m.api.chatOpen.mockResolvedValue(opened(S1, { rows: running, running: true }))
    m.emit('resync', {}, S1)
    await waitFor(() => expect(m.r.result.current.isRunning).toBe(true))
    let fail = (_: Error): void => {}
    m.api.chatSteer.mockReturnValueOnce(new Promise((_r, f) => (fail = f)))
    let sent: Promise<boolean>
    act(() => void (sent = m.r.result.current.steer('quickly')))
    expect(m.texts()).toEqual(['yes', 'get going', 'quickly'])
    const load = reload === 'none' ? null : slowOpen(m)
    const answer = opened(S1, { rows: runs ? running : [...running, row(4, 'assistant', 'done')], running: runs })
    if (load) m.emit('resync', {}, S1)
    if (reload === 'before') {
      await act(async () => load!.resolve(answer))
      expect(m.texts()).toEqual(['yes', 'get going', 'quickly'])
    }
    await act(async () => {
      fail(new Error('x'))
      expect(await sent).toBe(false)
    })
    if (reload === 'during') await act(async () => load!.resolve(answer))
    return m
  }

  test.each([['none', true], ['before', true], ['during', true], ['before', false], ['during', false]] as const)('leaves no bubble: loaded again %s, still running %s', async (reload, runs) => {
    const m = await failing(reload, runs)
    expect(m.texts()).toEqual(['yes', 'get going'])
    expect(m.r.result.current.isRunning).toBe(runs)
    // Sent again: one bubble.
    m.api.chatSteer.mockResolvedValueOnce({ status: 'queued' })
    await act(async () => void (await m.r.result.current.steer('quickly')))
    expect(m.texts()).toEqual(['yes', 'get going', 'quickly'])
  })
})
