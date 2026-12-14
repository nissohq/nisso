import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { vi } from 'vitest'
import type { PublishedAppView } from '../../shared/apps'
import type { NissoApi } from '../../shared/ipc'
import { NavProvider, type Nav } from '../shell/Nav'
import { PaneHostProvider } from '../shell/PaneHost'
import { PublishedAppsPage } from './PublishedAppsPage'
import { IDENTITY } from '../../shared/identity'

const app = (over: Partial<PublishedAppView> = {}): PublishedAppView => ({
  slug: 'report',
  title: 'Weekly report',
  profile: 'seo',
  createdAt: 1_700_000_000,
  updatedAt: 1_700_000_000,
  currentVersion: 2,
  versions: [
    { n: 1, createdAt: 1_699_000_000, note: 'first', size: 10, files: 1 },
    { n: 2, createdAt: 1_700_000_000, note: 'new chart', size: 12, files: 2 }
  ],
  url: 'http://127.0.0.1:9782/apps/report/',
  thumbnail: null,
  installed: false,
  ...over
})

function setup(list: PublishedAppView[], extra: Partial<Record<keyof NissoApi, unknown>> = {}) {
  let changed: () => void = () => {}
  const api = {
    appsList: vi.fn(async () => list),
    onAppsChanged: vi.fn((cb: () => void) => { changed = cb; return () => {} }),
    appsOpen: vi.fn(async () => {}),
    appsInstall: vi.fn(async () => {}),
    appsUninstall: vi.fn(async () => {}),
    appsReveal: vi.fn(async () => {}),
    appsRename: vi.fn(async () => {}),
    appsRemove: vi.fn(async () => {}),
    appsSetVersion: vi.fn(async () => {}),
    openExternal: vi.fn(async () => {}),
    copyText: vi.fn(async () => {}),
    bots: vi.fn(async () => []),
    botProfiles: vi.fn(async () => []),
    onConn: vi.fn(() => () => {}),
    ...extra
  } as unknown as NissoApi
  window.nisso = api
  const nav: Nav = { route: 'apps', navigate: vi.fn(), openSession: vi.fn(), openBot: vi.fn(), openFile: vi.fn(), consumeReveal: vi.fn() }
  const host = { open: vi.fn(), close: vi.fn(), openItem: vi.fn(), openTask: vi.fn(), selectedKey: null }
  render(<NavProvider value={nav}><PaneHostProvider value={host}><PublishedAppsPage /></PaneHostProvider></NavProvider>)
  return { api, nav, host, fire: () => changed() }
}
it('shows the server error with a retry button that retries and reloads', async () => {
  let err: string | null = 'The published apps server did not start: port 9782 is busy.'
  const { api } = setup([app()], {
    appsServerStatus: vi.fn(async () => ({ error: err })),
    appsServerRetry: vi.fn(async () => { err = null })
  })
  expect(await screen.findByText(/port 9782/i)).toBeInTheDocument()
  await userEvent.click(screen.getByRole('button', { name: 'Try again' }))
  expect(api.appsServerRetry).toHaveBeenCalled()
  await waitFor(() => expect(screen.queryByText(/port taken/)).toBeNull())
})

const menu = async (name = 'More') => userEvent.click(await screen.findByRole('button', { name }))

test('empty state', async () => {
  setup([])
  const empty = await screen.findByRole('status', { name: 'No published app' })
  expect(empty).toHaveTextContent('No published app yet. Ask a bot to build one.')
})

test('the header has the title, the count and the one-line explainer', async () => {
  setup([app(), app({ slug: 'another', title: 'Other' })])
  await screen.findByRole('article', { name: 'Weekly report' })
  expect(screen.getByRole('heading', { level: 1, name: 'Published apps' })).toBeInTheDocument()
  expect(screen.getByLabelText('2 items')).toHaveTextContent('2')
  expect(screen.getByText(/Apps, and what the bots made in conversations/)).toBeInTheDocument()
  await userEvent.click(screen.getByRole('button', { name: 'Apps' }))
  expect(screen.getByText('Small apps built by your bots. Click to open one in a new tab; the rest is in the ⋯ menu. They run on this machine only.')).toBeInTheDocument()
})

test('the card shows the bot, a short day label and the current version chip', async () => {
  const y = new Date()
  y.setDate(y.getDate() - 1)
  y.setHours(12, 0, 0, 0)
  setup([app({ updatedAt: Math.floor(y.getTime() / 1000) })])
  const a = await screen.findByRole('article', { name: 'Weekly report' })
  expect(within(a).getByText('seo · yesterday')).toBeInTheDocument()
  expect(within(a).getByText('Version 2')).toBeInTheDocument()
})

test('without a thumbnail the card shows the tinted placeholder', async () => {
  setup([app()])
  const a = await screen.findByRole('article', { name: 'Weekly report' })
  expect(a.querySelector('img')).toBeNull()
  expect(a.querySelector('.ap-skel')).not.toBeNull()
})

test('clicking the card opens the app in a new pane tab (no Open button, no panel)', async () => {
  const { api, host } = setup([app()])
  const a = await screen.findByRole('article', { name: 'Weekly report' })
  expect(within(a).queryByRole('button', { name: 'Open' })).toBeNull()
  await menu()
  expect(host.open).not.toHaveBeenCalled()
  await userEvent.keyboard('{Escape}')
  await userEvent.click(within(a).getByRole('heading', { name: 'Weekly report' }))
  expect(host.open).toHaveBeenCalledWith({ kind: 'url', url: 'http://127.0.0.1:9782/apps/report/', title: 'Weekly report' })
  expect(api.appsOpen).not.toHaveBeenCalled()
  expect(screen.queryByRole('complementary')).toBeNull()
})

test('Enter on the focused card opens the app in a tab', async () => {
  const { host } = setup([app()])
  const a = await screen.findByRole('article', { name: 'Weekly report' })
  a.focus()
  await userEvent.keyboard('{Enter}')
  expect(host.open).toHaveBeenCalledTimes(1)
})

test('menu: Open in a new window opens the app window; Details opens the panel', async () => {
  const { api, host } = setup([app()])
  await menu()
  await userEvent.click(screen.getByRole('menuitem', { name: 'Open in a new window' }))
  expect(api.appsOpen).toHaveBeenCalledWith('report')
  await menu()
  await userEvent.click(screen.getByRole('menuitem', { name: 'Details' }))
  const panel = await screen.findByRole('complementary', { name: 'Weekly report · preview' })
  expect(within(panel).getByRole('button', { name: 'Open' })).toBeInTheDocument()
  expect(host.open).not.toHaveBeenCalled()
})

test('a card shows the current version note as its description', async () => {
  setup([app()])
  expect(within(await screen.findByRole('article', { name: 'Weekly report' })).getByText('new chart')).toBeInTheDocument()
})

test('a card shows title, bot · date, and Desktop app only when installed', async () => {
  setup([app(), app({ slug: 'another', title: 'Other', installed: true })])
  const a = await screen.findByRole('article', { name: 'Weekly report' })
  expect(within(a).getByRole('heading', { name: 'Weekly report' })).toBeInTheDocument()
  expect(within(a).getByText(/^seo · /)).toBeInTheDocument()
  expect(within(a).queryByText('Desktop app')).toBeNull()
  expect(within(screen.getByRole('article', { name: 'Other' })).getByText('Desktop app')).toBeInTheDocument()
})

test('a thumbnail is shown when there is one', async () => {
  setup([app({ thumbnail: 'data:image/png;base64,AQID' })])
  const a = await screen.findByRole('article', { name: 'Weekly report' })
  expect(a.querySelector('img')).toHaveAttribute('src', 'data:image/png;base64,AQID')
})

test('the list refreshes on appsChanged', async () => {
  const { api, fire } = setup([app()])
  await screen.findByRole('article', { name: 'Weekly report' })
  fire()
  await waitFor(() => expect(api.appsList).toHaveBeenCalledTimes(2))
})

test('menu: Open in the browser and Copy link use the local url', async () => {
  const { api } = setup([app()])
  await menu()
  await userEvent.click(screen.getByRole('menuitem', { name: 'Open in browser' }))
  expect(api.openExternal).toHaveBeenCalledWith('http://127.0.0.1:9782/apps/report/')
  await menu()
  await userEvent.click(screen.getByRole('menuitem', { name: 'Copy link' }))
  expect(api.copyText).toHaveBeenCalledWith('http://127.0.0.1:9782/apps/report/')
  expect(await screen.findByText('Link copied.')).toBeInTheDocument()
})

test('menu: Install as a desktop app installs, says it in one sentence about the Dock, and offers Show in Finder', async () => {
  const { api } = setup([app()])
  await menu()
  await userEvent.click(screen.getByRole('menuitem', { name: 'Install as a desktop app' }))
  expect(api.appsInstall).toHaveBeenCalledWith('report')
  expect(await screen.findByText(new RegExp(`While it runs, the Dock shows the ${IDENTITY.productName} icon`))).toBeInTheDocument()
  await userEvent.click(screen.getByRole('button', { name: 'Show in Finder' }))
  expect(api.appsReveal).toHaveBeenCalledWith('report')
})

test('menu: an installed app offers Remove the desktop app (not Install)', async () => {
  const { api } = setup([app({ installed: true })])
  await menu()
  expect(screen.queryByRole('menuitem', { name: 'Install as a desktop app' })).toBeNull()
  await userEvent.click(screen.getByRole('menuitem', { name: 'Remove desktop app' }))
  expect(api.appsUninstall).toHaveBeenCalledWith('report')
})

test("menu: Ask the bot opens that bot's new chat with a prefilled message", async () => {
  const { nav } = setup([app()])
  await menu()
  await userEvent.click(screen.getByRole('menuitem', { name: 'Ask the bot to change it' }))
  expect(nav.openSession).toHaveBeenCalledWith('', 'seo', expect.stringContaining('Weekly report'))
  expect((nav.openSession as ReturnType<typeof vi.fn>).mock.calls[0][2]).toContain('report')
})

test('menu: Rename renames through appsRename', async () => {
  const { api } = setup([app()])
  await menu()
  await userEvent.click(screen.getByRole('menuitem', { name: 'Rename' }))
  const input = screen.getByRole('textbox', { name: 'New app title' })
  await userEvent.clear(input)
  await userEvent.type(input, 'New title')
  await userEvent.click(screen.getByRole('button', { name: 'Save' }))
  expect(api.appsRename).toHaveBeenCalledWith('report', 'New title')
})

test('menu: Delete asks first; Cancel does nothing, Yes removes', async () => {
  const { api } = setup([app()])
  await menu()
  await userEvent.click(screen.getByRole('menuitem', { name: 'Delete' }))
  expect(api.appsRemove).not.toHaveBeenCalled()
  expect(screen.getByText(/Delete this app for good/)).toBeInTheDocument()
  await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  expect(api.appsRemove).not.toHaveBeenCalled()
  await menu()
  await userEvent.click(screen.getByRole('menuitem', { name: 'Delete' }))
  await userEvent.click(screen.getByRole('button', { name: 'Yes' }))
  expect(api.appsRemove).toHaveBeenCalledWith('report')
})

test('Versions opens the preview panel next to the grid: newest first, Restore this switches an older one, the current one has no button', async () => {
  const { api } = setup([app()])
  await menu()
  await userEvent.click(screen.getByRole('menuitem', { name: 'Versions' }))
  const panel = await screen.findByRole('complementary', { name: 'Weekly report · preview' })
  expect(screen.getByRole('article', { name: 'Weekly report' })).toBeInTheDocument()
  const rows = within(within(panel).getByRole('list', { name: 'Versions' })).getAllByRole('listitem')
  expect(rows[0]).toHaveTextContent(/^Version 2/)
  expect(rows[0]).toHaveTextContent(/new chart/)
  expect(within(rows[0]).queryByRole('button')).toBeNull()
  expect(within(rows[0]).getByText('Current')).toBeInTheDocument()
  expect(rows[1]).toHaveTextContent(/^Version 1/)
  expect(rows[1]).toHaveTextContent(/first/)
  await userEvent.click(within(rows[1]).getByRole('button', { name: 'Restore this' }))
  expect(api.appsSetVersion).toHaveBeenCalledWith('report', 1)
  await userEvent.click(within(panel).getByRole('button', { name: 'Close preview' }))
  expect(screen.queryByRole('complementary')).toBeNull()
})

test('Escape closes the versions panel', async () => {
  setup([app()])
  await menu()
  await userEvent.click(screen.getByRole('menuitem', { name: 'Versions' }))
  await screen.findByRole('complementary', { name: 'Weekly report · preview' })
  await userEvent.keyboard('{Escape}')
  expect(screen.queryByRole('complementary')).toBeNull()
})

test('an action error is shown on the card', async () => {
  setup([app()], { appsInstall: vi.fn(async () => { throw new Error("Error invoking remote method 'nisso:appsInstall': Error: It failed.") }) })
  await menu()
  await userEvent.click(screen.getByRole('menuitem', { name: 'Install as a desktop app' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('It failed.')
})

test('a load error is shown', async () => {
  setup([], { appsList: vi.fn(async () => { throw new Error('boom') }) })
  expect(await screen.findByRole('alert')).toHaveTextContent('boom')
})

test('the panel shows the last 3 versions; All versions (N) expands the rest', async () => {
  const versions = Array.from({ length: 5 }, (_, i) => ({ n: i + 1, createdAt: 1_700_000_000 + i * 86_400, note: `v${i + 1}`, size: 1, files: 1 }))
  setup([app({ currentVersion: 5, versions })])
  await menu()
  await userEvent.click(screen.getByRole('menuitem', { name: 'Details' }))
  const panel = await screen.findByRole('complementary')
  const list = within(panel).getByRole('list', { name: 'Versions' })
  expect(within(list).getAllByRole('listitem')).toHaveLength(3)
  await userEvent.click(within(panel).getByRole('button', { name: 'All versions (5)' }))
  expect(within(list).getAllByRole('listitem')).toHaveLength(5)
})
