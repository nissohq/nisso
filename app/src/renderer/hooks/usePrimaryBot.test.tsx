import { act, renderHook, waitFor } from '@testing-library/react'
import type { NissoApi } from '../../shared/ipc'
import { LIFECYCLE_EVENT } from './useBotNames'
import { setPrimaryBot, usePrimaryBot } from './usePrimaryBot'

const BOTS = [{ name: 'default', displayName: 'Nisso', state: 'idle' }, { name: 'sage', displayName: 'Sage', state: 'idle' }]

function setup(o: { getAppPrefs?: () => Promise<unknown>; bots?: () => Promise<unknown> } = {}) {
  const api = {
    getAppPrefs: vi.fn(o.getAppPrefs ?? (async () => ({ primaryBot: 'sage' }))),
    setAppPrefs: vi.fn(async (p: object) => p),
    bots: vi.fn(o.bots ?? (async () => BOTS))
  }
  window.nisso = api as unknown as NissoApi
  return { api, ...renderHook(() => usePrimaryBot()) }
}

test('the chosen bot', async () => {
  const { result } = setup()
  await waitFor(() => expect(result.current).toBe('sage'))
})

test('the main bot when nothing is chosen, it cannot be read, or the Mac is too old to tell', async () => {
  for (const getAppPrefs of [async () => ({ primaryBot: 'default' }), async () => Promise.reject(new Error('x')), async () => ({ hiddenBots: [] })]) {
    const { result, unmount } = setup({ getAppPrefs })
    await act(async () => {})
    expect(result.current).toBe('default')
    unmount()
  }
})

test('the chosen one also while the bots are not known', async () => {
  const { result } = setup({ bots: () => new Promise(() => {}) })
  await waitFor(() => expect(result.current).toBe('sage'))
})

test('the main bot when the chosen one is gone; its new name when it was renamed', async () => {
  let stored = 'old'
  const { result, api } = setup({ getAppPrefs: async () => ({ primaryBot: stored }) })
  await waitFor(() => expect(api.getAppPrefs).toHaveBeenCalledTimes(2))
  expect(result.current).toBe('default')
  stored = 'sage'
  await act(async () => void window.dispatchEvent(new Event('focus')))
  await waitFor(() => expect(result.current).toBe('sage'))
})

test('asked again once the connection is back, and after a bot was renamed here', async () => {
  let stored = 'default'
  const api = {
    getAppPrefs: vi.fn().mockRejectedValueOnce(new Error('down')).mockImplementation(async () => ({ primaryBot: stored })),
    bots: vi.fn(async () => [...BOTS, { name: 'nim', displayName: 'Nim', state: 'idle' }]),
    onConn: vi.fn((cb: (c: object) => void) => (void cb, () => {}))
  }
  window.nisso = api as unknown as NissoApi
  const { result } = renderHook(() => usePrimaryBot())
  await act(async () => {})
  stored = 'sage'
  const conns = api.onConn.mock.calls.map(([cb]) => cb)
  await act(async () => conns.forEach((cb) => cb({ server: 'up', auth: 'signed-in' })))
  expect(result.current).toBe('sage')
  stored = 'nim'
  await act(async () => void window.dispatchEvent(new CustomEvent(LIFECYCLE_EVENT)))
  expect(result.current).toBe('nim')
})

test('an older app on the Mac that does not store it: an error, and nothing changes', async () => {
  const { result, api } = setup({ getAppPrefs: async () => ({}) })
  await act(async () => {})
  api.setAppPrefs.mockResolvedValueOnce({ hiddenBots: [] })
  await expect(setPrimaryBot('sage')).rejects.toThrow()
  expect(result.current).toBe('default')
})

test('a choice is stored and seen at once; one that could not be stored changes nothing', async () => {
  const { result, api } = setup({ getAppPrefs: async () => ({ primaryBot: 'default' }) })
  await act(async () => {})
  await act(() => setPrimaryBot('sage'))
  expect(api.setAppPrefs).toHaveBeenCalledWith({ primaryBot: 'sage' })
  expect(result.current).toBe('sage')
  api.setAppPrefs.mockRejectedValueOnce(new Error('x'))
  await expect(setPrimaryBot('default')).rejects.toThrow('x')
  expect(result.current).toBe('sage')
})
