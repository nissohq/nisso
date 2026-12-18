import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { NissoApi } from '../../../shared/ipc'
import { NavProvider, type Nav } from '../../shell/Nav'
import { BotActionsMenu } from './BotActionsMenu'
import { clearBotToast } from './toast'

function mount(name: string, paused = false, prefs: object = {}) {
  const api = {
    getAppPrefs: vi.fn(async () => ({ hiddenBots: [], ...prefs })),
    setAppPrefs: vi.fn(async (p: object) => p),
    botPause: vi.fn(async () => ({ ok: true, life: {} })),
    botResume: vi.fn(async () => ({ ok: true, life: {} })),
    botExport: vi.fn(async () => ({ archive: '/Users/x/Downloads/sage-2026-12-09.tar.gz' })),
    botDeletePreview: vi.fn(async () => ({ id: name, displayName: name, sessions: 6, cronJobs: [], skills: 14, channels: [], alias: true, kanbanTasks: 0 })),
    botReveal: vi.fn(async () => {}),
    botProfiles: vi.fn(async () => []),
    bots: vi.fn(async () => [])
  }
  window.nisso = api as unknown as NissoApi
  const nav = { route: 'bots', navigate: vi.fn(), openSession: vi.fn(), openBot: vi.fn(), openFile: vi.fn(), consumeReveal: vi.fn() } as unknown as Nav
  render(
    <NavProvider value={nav}>
      <BotActionsMenu bot={{ name, displayName: name === 'default' ? 'Nisso' : 'Sage' }} paused={paused} placement="header" />
    </NavProvider>
  )
  fireEvent.click(screen.getByRole('button', { name: /actions/ }))
  return { api, nav }
}

afterEach(() => {
  localStorage.clear()
  clearBotToast()
  delete (window as unknown as { __NISSO_MOBILE__?: boolean }).__NISSO_MOBILE__
})

test('a bot gets the full menu in the mockup order', () => {
  mount('sage')
  expect(screen.getAllByRole('menuitem').map((b) => b.textContent)).toEqual([
    '‖PauseDoes not answer on Telegram, its routines stop',
    '★Make it the primary botNew conversations start with it',
    '⊘Hide from the sidebar',
    '▦Open on the Kanban',
    '▤Profile folder in Finder',
    '↓Export….tar.gz, without keys',
    '⌫Delete bot…'
  ])
})

test('the main bot (default) can never be paused or deleted', () => {
  mount('default')
  const labels = screen.getAllByRole('menuitem').map((b) => b.textContent ?? '')
  expect(labels.some((l) => l.includes('Pause') || l.includes('Resume') || l.startsWith('Delete'))).toBe(false)
  expect(labels.some((l) => l.includes('in Finder'))).toBe(true)
})

test('a bot is made the primary one, and then no longer offers it', async () => {
  const { api } = mount('sage')
  fireEvent.click(screen.getByRole('menuitem', { name: /primary/ }))
  await waitFor(() => expect(api.setAppPrefs).toHaveBeenCalledWith({ primaryBot: 'sage' }))
  fireEvent.click(screen.getByRole('button', { name: /actions/ }))
  await waitFor(() => expect(screen.queryByRole('menuitem', { name: /primary/ })).toBeNull())
})

test('a paused bot offers Resume, which resumes', async () => {
  const { api } = mount('sage', true)
  fireEvent.click(screen.getByRole('menuitem', { name: /Resume/ }))
  await waitFor(() => expect(api.botResume).toHaveBeenCalledWith('sage'))
})

test('on the phone: no pause, delete, export or Finder', () => {
  ;(window as unknown as { __NISSO_MOBILE__?: boolean }).__NISSO_MOBILE__ = true
  mount('sage')
  const labels = screen.getAllByRole('menuitem').map((b) => b.textContent ?? '')
  expect(labels).toEqual(['★Make it the primary botNew conversations start with it', '⊘Hide from the sidebar', '▦Open on the Kanban'])
})

test('Finder reveals the folder of the bot; Kanban navigates', () => {
  const { api, nav } = mount('sage')
  fireEvent.click(screen.getByRole('menuitem', { name: /in Finder/ }))
  expect(api.botReveal).toHaveBeenCalledWith('sage')
  fireEvent.click(screen.getByRole('button', { name: /actions/ }))
  fireEvent.click(screen.getByRole('menuitem', { name: /on the Kanban/ }))
  expect(nav.navigate).toHaveBeenCalledWith('kanban')
})

test('Delete bot… opens the delete dialog', async () => {
  mount('sage')
  fireEvent.click(screen.getByRole('menuitem', { name: /Delete bot/ }))
  expect(await screen.findByRole('alertdialog', { name: 'Delete Sage' })).toBeInTheDocument()
})

test('with the kanban off the menu does not lead there', async () => {
  mount('sage', false, { kanban: false })
  await waitFor(() => expect(screen.queryByRole('menuitem', { name: /on the Kanban/ })).toBeNull())
  expect(screen.getByRole('menuitem', { name: /Hide from the sidebar/ })).toBeInTheDocument()
})
