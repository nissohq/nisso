import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { EdgeState } from '../../shared/edge'
import type { InboxItem } from '../../shared/inbox'
import { LIFECYCLE_EVENT } from '../hooks/useBotNames'
import { EdgeTab } from './EdgeTab'

const now = Math.floor(Date.now() / 1000)
const todo = (who: string, n = 0): InboxItem => ({ key: `kanban:b:${who}${n}`, kind: 'blocked', title: 't', who, at: now - 10 })

function setup(o: { items?: InboxItem[]; hidden?: string[]; open?: EdgeState['open'] } = {}) {
  const push: { state?: (s: EdgeState) => void; prefs?: (p: object) => void } = {}
  const listeners: ((p: object) => void)[] = []
  const api = {
    bots: vi.fn(async () => [
      { name: 'ember', displayName: 'Ember', state: 'idle' },
      { name: 'default', displayName: 'Nisso', state: 'idle' },
      { name: 'nim', displayName: 'Nim', state: 'idle' }
    ]),
    getAppPrefs: vi.fn(async () => ({ hiddenBots: o.hidden ?? [] })),
    onAppPrefs: vi.fn((cb: (p: object) => void) => {
      listeners.push(cb)
      push.prefs = (p) => listeners.forEach((fn) => fn(p))
      return () => {}
    }),
    inbox: vi.fn(async () => o.items ?? []),
    onInbox: vi.fn(() => () => {}),
    botAvatar: vi.fn(async () => null),
    edgeState: vi.fn(async () => ({ side: 'right', open: o.open ?? null })),
    onEdgeState: vi.fn((cb: (s: EdgeState) => void) => ((push.state = cb), () => {})),
    edgeToggle: vi.fn(async () => {}),
    edgeTabHeight: vi.fn(async () => {}),
    edgeDrag: vi.fn(async () => {})
  }
  window.nisso = api as never
  render(<EdgeTab />)
  return { api, push }
}
const names = () => screen.getAllByRole('button').map((b) => b.getAttribute('aria-label'))

test('the bots of the sidebar in its order, then Needs you', async () => {
  const { push } = setup({ hidden: ['nim'] })
  await screen.findByRole('button', { name: 'Ember' })
  expect(names()).toEqual(['Nisso', 'Ember', 'Needs you'])
  act(() => push.prefs!({ hiddenBots: ['ember'] }))
  expect(names()).toEqual(['Nisso', 'Nim', 'Needs you'])
})

test('a waiting bot has its number, Needs you the number of all, the hidden bots’ too', async () => {
  setup({ hidden: ['nim'], items: [todo('ember', 1), todo('ember', 2), todo('nim')] })
  expect(await screen.findByRole('button', { name: 'Ember, 2 waiting for you' })).toHaveTextContent('2')
  expect(screen.getByRole('button', { name: 'Needs you, 3 waiting for you' })).toHaveTextContent('3')
  expect(screen.getByRole('button', { name: 'Nisso' })).toHaveTextContent(/^\D*$/)
})

test('a click asks for the bot or Needs you; the open one is marked', async () => {
  const { api, push } = setup()
  fireEvent.click(await screen.findByRole('button', { name: 'Ember' }))
  expect(api.edgeToggle).toHaveBeenCalledWith({ kind: 'bot', profile: 'ember' })
  fireEvent.click(screen.getByRole('button', { name: 'Needs you' }))
  expect(api.edgeToggle).toHaveBeenLastCalledWith({ kind: 'inbox' })
  act(() => push.state!({ side: 'left', open: { kind: 'bot', profile: 'ember' } }))
  expect(screen.getByRole('button', { name: 'Ember' })).toHaveAttribute('aria-pressed', 'true')
  expect(screen.getByRole('button', { name: 'Nisso' })).toHaveAttribute('aria-pressed', 'false')
  expect(screen.getByRole('navigation')).toHaveAttribute('data-side', 'left')
})

test('a press that hardly moves is a click, a longer way is a drag and no click', async () => {
  const { api } = setup()
  const b = await screen.findByRole('button', { name: 'Ember' })
  const press = (dx: number) => {
    fireEvent.pointerDown(b, { button: 0, screenX: 100, screenY: 100 })
    fireEvent.pointerMove(window, { screenX: 100 + dx, screenY: 100 })
    fireEvent.pointerUp(window, { screenX: 100 + dx, screenY: 100 })
    fireEvent.click(b)
  }
  press(4)
  expect(api.edgeDrag).not.toHaveBeenCalled()
  expect(api.edgeToggle).toHaveBeenCalledTimes(1)
  press(6)
  expect(api.edgeDrag.mock.calls.map((c: unknown[]) => c[0])).toEqual(['start', 'move', 'end'])
  expect(api.edgeToggle).toHaveBeenCalledTimes(1)
  press(0)
  expect(api.edgeToggle).toHaveBeenCalledTimes(2)
})

test('it tells how high it is, again when a bot leaves', async () => {
  const { api, push } = setup()
  await waitFor(() => expect(api.edgeTabHeight).toHaveBeenLastCalledWith(62 + 4 * 40 - 4))
  act(() => push.prefs!({ hiddenBots: ['ember'] }))
  await waitFor(() => expect(api.edgeTabHeight).toHaveBeenLastCalledWith(62 + 3 * 40 - 4))
})

test('its ground lets through as much as the settings say, at once', async () => {
  const { push } = setup()
  const tab = await screen.findByRole('navigation')
  expect(tab.style.getPropertyValue('--edge-fill')).toBe('20%') // glass by default
  act(() => push.prefs!({ hiddenBots: [], edgeGlass: 0 }))
  expect(tab.style.getPropertyValue('--edge-fill')).toBe('100%')
  expect(tab).not.toHaveAttribute('data-glass')
  act(() => push.prefs!({ hiddenBots: [], edgeGlass: 50 }))
  expect(tab.style.getPropertyValue('--edge-fill')).toBe('50%')
  act(() => push.prefs!({ hiddenBots: [], edgeGlass: 100 }))
  expect(tab.style.getPropertyValue('--edge-fill')).toBe('0%') // nothing but the glass
})

test('it does not ask for the bots all the time; a change in another window reaches it at once', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  try {
    const { api } = setup()
    await screen.findByRole('button', { name: 'Ember' })
    api.bots.mockClear()
    await act(() => vi.advanceTimersByTimeAsync(120_000))
    expect(api.bots).not.toHaveBeenCalled()
    act(() => void window.dispatchEvent(new CustomEvent(LIFECYCLE_EVENT, { detail: { relayed: true } })))
    await waitFor(() => expect(api.bots).toHaveBeenCalledTimes(1))
  } finally {
    vi.useRealTimers()
  }
})
