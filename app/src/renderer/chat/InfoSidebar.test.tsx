import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { BrowserState } from '../../shared/browser'
import { ChatView } from './ChatView'
import { LIVE_WIDTH, TAB_KEY, WIDTH_KEY } from './panel/infoLayout'
import { openInfoTab } from './panel/infoTab'
import { mockChatApi } from './testApi'

// The tab bodies have their own tests (BrowserTab/ScreenTab); here only the shell is under test.
vi.mock('./panel/browser/BrowserTab', () => ({ BrowserTab: () => <div>Use the browser</div> }))
vi.mock('./panel/screen/ScreenTab', () => ({ ScreenTab: () => <div>Screen body</div> }))

const bstate = (over: Partial<BrowserState> = {}): BrowserState => ({ profile: 'default', enabled: true, tabs: [{ id: '1', title: 't', url: 'https://x', loading: false, active: true }], control: 'bot', ...over })

function setup(extra: Record<string, unknown> = {}) {
  const m = mockChatApi()
  Object.assign(m.api, { sessionTasks: vi.fn(async () => []), ...extra })
  return m
}
const infoBtn = () => screen.findByRole('button', { name: 'Information' })
const chatRoot = () => document.querySelector<HTMLElement>('.chat')!

beforeEach(() => localStorage.clear())

test('four tabs; the live tabs show their tab components', async () => {
  setup()
  render(<ChatView storedId="s1" profile="default" />)
  await userEvent.click(await infoBtn())
  expect(screen.getAllByRole('tab').map((t) => t.textContent?.replace(/\s+/g, ' ').trim())).toEqual(['Tasks 0', 'Artifacts 0', 'Browser', 'Screen'])
  await userEvent.click(screen.getByRole('tab', { name: /Browser/ }))
  expect(screen.getByRole('tab', { name: /Browser/ })).toHaveAttribute('aria-selected', 'true')
  expect(screen.getByText(/Use the browser/)).toBeInTheDocument()
  expect(localStorage.getItem(TAB_KEY)).toBe('browser')
  await userEvent.click(screen.getByRole('tab', { name: /Screen/ }))
  expect(localStorage.getItem(TAB_KEY)).toBe('screen')
})

test('the panel is 360 px on Tasks/Artifacts and 584 px on the live tabs', async () => {
  setup()
  render(<ChatView storedId="s1" profile="default" />)
  await userEvent.click(await infoBtn())
  expect(chatRoot().style.getPropertyValue('--info-w')).toBe('360px')
  await userEvent.click(screen.getByRole('tab', { name: /Browser/ }))
  expect(chatRoot().style.getPropertyValue('--info-w')).toBe(`${LIVE_WIDTH}px`)
  expect(LIVE_WIDTH).toBe(584)
  await userEvent.click(screen.getByRole('tab', { name: /Artifacts/ }))
  expect(chatRoot().style.getPropertyValue('--info-w')).toBe('360px')
})

test('the left edge resizes the live tabs (keyboard), and the width is remembered', async () => {
  setup()
  render(<ChatView storedId="s1" profile="default" />)
  await userEvent.click(await infoBtn())
  expect(screen.queryByRole('separator', { name: 'Resize panel' })).toBeNull()
  await userEvent.click(screen.getByRole('tab', { name: /Screen/ }))
  const sep = screen.getByRole('separator', { name: 'Resize panel' })
  expect(sep).toHaveAttribute('aria-valuenow', '584')
  sep.focus()
  await userEvent.keyboard('{ArrowLeft}')
  // jsdom has no layout: the available width is 0, so the clamp keeps the 360 px minimum
  expect(Number(localStorage.getItem(WIDTH_KEY))).toBeGreaterThanOrEqual(360)
})

test('openInfoTab opens the panel on that tab, in the named conversation only', async () => {
  setup()
  render(<ChatView storedId="s1" profile="default" />)
  await infoBtn()
  expect(screen.queryByRole('complementary', { name: 'Information' })).toBeNull()
  act(() => openInfoTab('default:other', 'browser'))
  expect(screen.queryByRole('complementary', { name: 'Information' })).toBeNull()
  act(() => openInfoTab('default:s1', 'browser'))
  expect(await screen.findByRole('complementary', { name: 'Information' })).toBeInTheDocument()
  expect(screen.getByRole('tab', { name: /Browser/ })).toHaveAttribute('aria-selected', 'true')
})

test('the live dots: the browser state colours the Browser tab and the Info button', async () => {
  let push: (s: BrowserState) => void = () => {}
  setup({
    browserState: vi.fn(async () => bstate()),
    onBrowserChanged: vi.fn((cb: (s: BrowserState) => void) => {
      push = cb
      return () => {}
    }),
    screenGetPlace: vi.fn(async () => 'browser'),
    screenStatus: vi.fn(async () => ({ accessibility: true, screenRecording: true, checkedAt: 1 }))
  })
  render(<ChatView storedId="s1" profile="default" />)
  const btn = await infoBtn()
  await waitFor(() => expect(btn.querySelector('[data-live="watch"]')).not.toBeNull())
  await userEvent.click(btn)
  expect(screen.getByRole('tab', { name: /Browser/ }).querySelector('[data-live="watch"]')).not.toBeNull()
  act(() => push(bstate({ control: 'user-explicit' })))
  await waitFor(() => expect(btn.querySelector('[data-live="user"]')).not.toBeNull())
  act(() => push(bstate({ enabled: false })))
  await waitFor(() => expect(btn.querySelector('[data-live]')).toBeNull())
})

test('a missing computer-use permission puts a red dot on Screen', async () => {
  setup({
    screenGetPlace: vi.fn(async () => 'local'),
    screenStatus: vi.fn(async () => ({ accessibility: true, screenRecording: false, checkedAt: 1 }))
  })
  render(<ChatView storedId="s1" profile="default" />)
  await userEvent.click(await infoBtn())
  await waitFor(() => expect(screen.getByRole('tab', { name: /Screen/ }).querySelector('[data-live="perm"]')).not.toBeNull())
})

test('with the kanban off the panel has no tasks, and opens on the artifacts', async () => {
  setup({ getAppPrefs: vi.fn(async () => ({ kanban: false })), sessionTasks: vi.fn(async () => [{ id: 't1', board: 'main', title: 'Old task', status: 'done' }]) })
  render(<ChatView storedId="s1" profile="default" />)
  await userEvent.click(await infoBtn())
  await waitFor(() => expect(screen.getAllByRole('tab').map((t) => t.textContent?.replace(/\s+/g, ' ').trim())).toEqual(['Artifacts 0', 'Browser', 'Screen']))
  expect(screen.getByRole('tab', { name: /Artifacts/ })).toHaveAttribute('aria-selected', 'true')
  expect(await infoBtn()).toHaveTextContent(/0$/)
})
