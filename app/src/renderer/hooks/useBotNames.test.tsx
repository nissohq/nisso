import { act, render, screen, waitFor } from '@testing-library/react'
import type { ConnState, NissoApi } from '../../shared/ipc'
import { useBotLifecycle, useBotList, useBots } from './useBotNames'

const BOTS = [{ name: 'nim', displayName: 'Nim', state: 'idle' as const }]

function fakeApi(bots: () => Promise<unknown>, botProfiles?: () => Promise<unknown>) {
  let conn: ((c: ConnState) => void) | null = null
  const a = {
    bots: vi.fn(bots),
    ...(botProfiles ? { botProfiles: vi.fn(botProfiles) } : {}),
    onConn: vi.fn((cb: (c: ConnState) => void) => {
      conn = cb
      return () => {
        conn = null
      }
    }),
    emit: (c: ConnState) => conn?.(c)
  }
  window.nisso = a as unknown as NissoApi
  return a
}

function Names({ id }: { id: string }) {
  const bots = useBots()
  return <p data-testid={id}>{bots.map((b) => b.displayName).join(',')}</p>
}
function State() {
  const { bots, loading } = useBotList()
  return <p data-testid="state">{loading ? 'loading' : bots === null ? 'none' : bots.length}</p>
}

test('consumers share one bots() fetch', async () => {
  const a = fakeApi(async () => BOTS)
  render(
    <>
      <Names id="a" />
      <Names id="b" />
      <State />
    </>
  )
  await waitFor(() => expect(screen.getByTestId('a')).toHaveTextContent('Nim'))
  expect(screen.getByTestId('b')).toHaveTextContent('Nim')
  expect(screen.getByTestId('state')).toHaveTextContent('1')
  expect(a.bots).toHaveBeenCalledTimes(1)
})

test('a failed startup fetch is retried when the connection becomes ready', async () => {
  let fail = true
  const a = fakeApi(async () => {
    if (fail) throw new Error('not ready')
    return BOTS
  })
  render(<Names id="a" />)
  await waitFor(() => expect(a.bots).toHaveBeenCalledTimes(1))
  expect(screen.getByTestId('a')).toHaveTextContent('')
  fail = false
  act(() => a.emit({ server: 'up', auth: 'signed-in' }))
  await waitFor(() => expect(screen.getByTestId('a')).toHaveTextContent('Nim'))
})

test('loading is true until the first list arrives', async () => {
  let resolve: (v: unknown) => void = () => {}
  fakeApi(() => new Promise((r) => (resolve = r)))
  render(<State />)
  expect(screen.getByTestId('state')).toHaveTextContent('loading')
  await act(async () => resolve(BOTS))
  expect(screen.getByTestId('state')).toHaveTextContent('1')
})

test('names come from the fast profiles call while the full status list is still loading', async () => {
  let resolve: (v: unknown) => void = () => {}
  fakeApi(
    () => new Promise((r) => (resolve = r)),
    async () => [{ name: 'nim', displayName: 'Nim (quick)' }]
  )
  render(
    <>
      <Names id="a" />
      <State />
    </>
  )
  await waitFor(() => expect(screen.getByTestId('a')).toHaveTextContent('Nim (quick)'))
  // the status list (Home, Bots) is still loading
  expect(screen.getByTestId('state')).toHaveTextContent('loading')
  await act(async () => resolve(BOTS))
  expect(screen.getByTestId('a')).toHaveTextContent('Nim')
  expect(screen.getByTestId('state')).toHaveTextContent('1')
})

function Life() {
  const { life } = useBotLifecycle(0)
  return <p data-testid="life">{[...life.values()].map((l) => `${l.name}:${l.paused ? 'paused' : 'on'}`).join(',') || 'none'}</p>
}

test('useBotLifecycle maps botLifecycle() by name and shares one call', async () => {
  const botLifecycle = vi.fn(async () => [
    { name: 'sage', paused: true, pausedAt: 5, pausedJobs: ['j'], gatewayRunning: false },
    { name: 'mira', paused: false, pausedAt: null, pausedJobs: [], gatewayRunning: true }
  ])
  window.nisso = { botLifecycle } as unknown as NissoApi
  render(<><Life /><Life /></>)
  await waitFor(() => expect(screen.getAllByTestId('life')[0]).toHaveTextContent('sage:paused,mira:on'))
  expect(botLifecycle).toHaveBeenCalledTimes(1)
})

test('useBotLifecycle: a failing call leaves an empty map (the list works without pause knowledge)', async () => {
  window.nisso = { botLifecycle: vi.fn(async () => Promise.reject(new Error('x'))) } as unknown as NissoApi
  render(<Life />)
  await waitFor(() => expect(window.nisso.botLifecycle).toHaveBeenCalled())
  expect(screen.getByTestId('life')).toHaveTextContent('none')
})
