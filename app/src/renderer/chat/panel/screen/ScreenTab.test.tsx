import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ServerRequest } from '../../../../shared/chat'
import type { CuaStatus, WorkPlace } from '../../../../shared/screen'
import type { ChatMessage, ToolPart } from '../../model'
import { ScreenTab } from './ScreenTab'
import { resetHoldState } from './useScreen'

const ok: CuaStatus = { accessibility: true, screenRecording: true, osVersion: '15.4', driverVersion: '0.58', checkedAt: Date.now() }

function setup(place: WorkPlace, status: CuaStatus = ok, over: Record<string, unknown> = {}) {
  const api = {
    screenGetPlace: vi.fn(async () => place),
    screenSetPlace: vi.fn(async (_p: string, next: WorkPlace) => next),
    screenStatus: vi.fn(async () => status),
    screenOpenSettings: vi.fn(async () => {}),
    screenHold: vi.fn(async () => {}),
    chatInterrupt: vi.fn(async () => ({ status: 'interrupted' })),
    chatImage: vi.fn(async (p: string) => `data:image/png;base64,${btoa(p)}`),
    ...over
  }
  ;(window as unknown as { nisso: unknown }).nisso = api
  return api
}

const tool = (id: string, args: Record<string, unknown>, extra: Partial<ToolPart> = {}): ToolPart => ({
  type: 'tool-call', toolCallId: id, toolName: 'computer_use', args, argsText: '{}', ...extra
})
const asst = (parts: ChatMessage['parts'], status: ChatMessage['status'] = 'complete'): ChatMessage => ({ id: 'm1', role: 'assistant', parts, status, createdAt: Date.now() - 5000 })
const request = (choices?: string[]): ServerRequest => ({
  id: 'srq-1', method: 'approval',
  params: { command: 'computer_use: click element #5', description: 'Allow computer_use to perform `click`?', ...(choices ? { choices } : {}) }
})

const mount = (p: Partial<React.ComponentProps<typeof ScreenTab>> = {}) =>
  render(<ScreenTab profile="sage" sessionKey="s1" messages={[]} pendingRequests={[]} onRespond={vi.fn(async () => {})} {...p} />)

beforeEach(() => resetHoldState())

test('missing permission: the card names CuaDriver, opens the right pane and rechecks', async () => {
  const api = setup('local', { ...ok, screenRecording: false })
  mount()
  expect(await screen.findByText('The bot cannot see this Mac yet')).toBeInTheDocument()
  expect(screen.getByText('CuaDriver')).toBeInTheDocument()
  expect(screen.getByText(/Missing/)).toBeInTheDocument()
  expect(screen.getByText(/Granted/)).toBeInTheDocument()
  await userEvent.click(screen.getByRole('button', { name: 'Open Settings' }))
  expect(api.screenOpenSettings).toHaveBeenCalledWith('screen')
  const before = api.screenStatus.mock.calls.length
  await userEvent.click(screen.getByRole('button', { name: 'Check again' }))
  expect(api.screenStatus.mock.calls.length).toBeGreaterThan(before)
  expect(screen.getByText(/macOS 15\.4 · cua-driver 0\.58/)).toBeInTheDocument()
})

test('off: the place list, Own desktop greyed with "Later" and not selectable', async () => {
  const api = setup('off')
  mount()
  expect(await screen.findByText('The bot has no access to this Mac')).toBeInTheDocument()
  const later = screen.getByRole('radio', { name: /Own desktop/ })
  expect(later).toHaveAttribute('aria-disabled', 'true')
  expect(within(later).getByText('Later')).toBeInTheDocument()
  await userEvent.click(later)
  expect(api.screenSetPlace).not.toHaveBeenCalled()
  await userEvent.click(screen.getByRole('radio', { name: /Browser only/ }))
  expect(api.screenSetPlace).toHaveBeenCalledWith('sage', 'browser')
})

test('the place grid switches the place; a failed write goes back and says so', async () => {
  const api = setup('local', ok, { screenSetPlace: vi.fn(async () => { throw new Error('The setting failed: cannot be reached') }) })
  mount()
  const grid = await screen.findByRole('radiogroup', { name: 'Where it works' })
  expect(within(grid).getAllByRole('radio')).toHaveLength(5)
  await waitFor(() => expect(within(grid).getByRole('radio', { name: 'This Mac' })).toHaveAttribute('aria-checked', 'true'))
  await userEvent.click(within(grid).getByRole('radio', { name: 'Off' }))
  expect(api.screenSetPlace).toHaveBeenCalledWith('sage', 'off')
  expect(await screen.findByRole('status')).toHaveTextContent('failed')
  await waitFor(() => expect(within(grid).getByRole('radio', { name: 'This Mac' })).toHaveAttribute('aria-checked', 'true'))
  expect(screen.queryByText('The bot has no access to this Mac')).toBeNull()
})

test('live: the picture, the step log and the age of the picture', async () => {
  setup('local')
  const messages = [asst([
    tool('a', { action: 'focus_app', app: 'Preview' }, { result: '{"ok":true}' }),
    tool('b', { action: 'capture' }, { result: '{}', imagePath: '/img/b.png' }),
    tool('c', { action: 'type', text: 'Width 1080' })
  ], 'pending')]
  mount({ messages })
  expect(await screen.findByText(/Live · updated \d+s ago/)).toBeInTheDocument()
  expect(await screen.findByAltText("The bot's screen")).toBeInTheDocument()
  expect(screen.getByText('Opened: Preview')).toBeInTheDocument()
  expect(screen.getByText('Typing: Width 1080')).toBeInTheDocument()
  expect(screen.getByText('View only')).toBeInTheDocument()
  expect(screen.getByText(/Steps/)).toHaveTextContent('Steps · 3')
  expect(screen.getByText('The bot: typing: Width 1080')).toBeInTheDocument()
})

test('approval: the same request, answered through onRespond; the wording and the sub-line follow the plan', async () => {
  setup('local')
  const onRespond = vi.fn(async () => {})
  const messages = [asst([tool('a', { action: 'click', element: 5 }), tool('z', { action: 'capture' }, { result: '{}', imagePath: '/img/z.png' })], 'pending')]
  mount({ messages, pendingRequests: [request(['once', 'session', 'always', 'deny'])], onRespond })
  expect(await screen.findByText('Waiting for approval')).toBeInTheDocument()
  expect(screen.getByText('The bot would click: element #5')).toBeInTheDocument()
  expect(screen.getByText('Paused · waiting for approval')).toBeInTheDocument()
  expect(screen.getByText('In every app: click, in the background')).toBeInTheDocument()
  expect(screen.queryByText(/Preview/)).toBeNull()
  await userEvent.click(screen.getByRole('button', { name: 'Always allow this action' }))
  expect(onRespond).toHaveBeenCalledWith('srq-1', { choice: 'always' })
  await userEvent.click(screen.getByRole('button', { name: 'Approve' }))
  expect(onRespond).toHaveBeenLastCalledWith('srq-1', { choice: 'once' })
  await userEvent.click(screen.getByRole('button', { name: 'Deny' }))
  expect(onRespond).toHaveBeenLastCalledWith('srq-1', { choice: 'deny' })
  await userEvent.click(screen.getByRole('button', { name: 'More answers' }))
  await userEvent.click(screen.getByRole('menuitem', { name: 'For this conversation' }))
  expect(onRespond).toHaveBeenLastCalledWith('srq-1', { choice: 'session' })
})

test('approval: a choice the request does not allow gets no button; other tools\' approvals are not shown', async () => {
  setup('local')
  const term: ServerRequest = { id: 'srq-2', method: 'approval', params: { command: 'rm -rf x', description: 'Delete', tool_name: 'terminal' } }
  mount({ messages: [asst([tool('a', { action: 'click', element: 1 })], 'pending')], pendingRequests: [term, request(['once', 'deny'])] })
  await screen.findByText('Waiting for approval')
  expect(screen.queryByRole('button', { name: 'Always allow this action' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'More answers' })).toBeNull()
  expect(screen.queryByText(/In every app/)).toBeNull()
  expect(screen.queryByText('rm -rf x')).toBeNull()
})

test('Take over stops the turn and holds; Hand back lets go; Stop only interrupts', async () => {
  const api = setup('local')
  const messages = [asst([tool('a', { action: 'capture' }, { result: '{}', imagePath: '/img/a.png' }), tool('b', { action: 'click', element: 2 })], 'pending')]
  mount({ messages })
  await userEvent.click(await screen.findByRole('button', { name: 'Stop' }))
  expect(api.chatInterrupt).toHaveBeenCalledWith('s1')
  expect(api.screenHold).not.toHaveBeenCalledWith('sage', true)
  api.chatInterrupt.mockClear()
  await userEvent.click(screen.getByRole('button', { name: 'Take over' }))
  await waitFor(() => expect(api.screenHold).toHaveBeenCalledWith('sage', true))
  expect(api.chatInterrupt).toHaveBeenCalledWith('s1')
  expect(await screen.findByText('The bot stops until you hand it back.')).toBeInTheDocument()
  await userEvent.click(screen.getByRole('button', { name: 'Hand back' }))
  await waitFor(() => expect(api.screenHold).toHaveBeenLastCalledWith('sage', false))
  await act(async () => {})
  expect(screen.getByRole('button', { name: 'Take over' })).toBeInTheDocument()
})

test('a successful place change tells the composer chip', async () => {
  setup('local')
  const seen = vi.fn()
  window.addEventListener('nisso:place-changed', (e) => seen((e as CustomEvent).detail))
  mount()
  await waitFor(() => expect(screen.getByRole('radio', { name: 'This Mac' })).toHaveAttribute('aria-checked', 'true'))
  await userEvent.click(screen.getByRole('radio', { name: 'Automatic' }))
  await waitFor(() => expect(seen).toHaveBeenCalledWith('sage'))
})

test('the hold follows main (a reload, a timeout in main): no stale local hold', async () => {
  let push: ((s: Record<string, unknown>) => void) | null = null
  setup('local', ok, {
    screenHoldState: vi.fn(async () => ({ sage: { endsAt: Date.now() + 60_000, refused: 0 } })),
    onScreenHoldChanged: vi.fn((cb) => ((push = cb), () => undefined))
  })
  mount({ messages: [asst([tool('a', { action: 'capture' }, { result: '{}', imagePath: '/img/a.png' })], 'pending')] })
  expect(await screen.findByText('The bot stops until you hand it back.')).toBeInTheDocument()
  act(() => push?.({}))
  expect(await screen.findByRole('button', { name: 'Take over' })).toBeInTheDocument()
})
