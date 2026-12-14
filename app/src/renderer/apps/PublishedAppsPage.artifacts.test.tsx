import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { vi } from 'vitest'
import type { ArtifactSource } from '../../shared/admin'
import type { NissoApi } from '../../shared/ipc'
import { clearArtifactsCache } from '../artifacts/useArtifacts'
import { PaneHostProvider, type PaneHost } from '../shell/PaneHost'
import { NavProvider, type Nav } from '../shell/Nav'
import { PublishedAppsPage } from './PublishedAppsPage'

const code = (lang: string, first: string) => '```' + lang + '\n' + [first, ...Array.from({ length: 16 }, (_, i) => `l${i}`)].join('\n') + '\n```'
const row = (id: number, content: string) => ({ id, role: 'assistant', content, tool_calls: null, tool_name: null, tool_call_id: null, timestamp: 1_700_000_000 + id })
const sources: ArtifactSource[] = [
  { session: { id: 's1', title: 'Calculator', profile: 'default' }, rows: [row(1, code('html', '<h1>Calculator</h1>')), row(2, code('json', '{'))] },
  { session: { id: 's2', title: 'FB ad', profile: 'default' }, rows: [row(3, 'Fut: http://localhost:5173/pricelist and ~/Documents/h/text.md')] }
]

function setup(extra: Record<string, unknown> = {}) {
  const open = vi.fn()
  const api = {
    appsList: vi.fn(async () => []),
    onAppsChanged: vi.fn(() => () => {}),
    adminProfiles: vi.fn(async () => [{ name: 'default', displayName: 'Nisso', isDefault: true }, { name: 'seo', displayName: 'Vesper', isDefault: false }]),
    adminRecentArtifactsSource: vi.fn(async (_l: unknown, p: string) => (p === 'default' ? sources : [])),
    fsRead: vi.fn(async (path: string) => ({ path, kind: 'text', mime: 'text/plain', size: 3, text: '# Text\nfirst row' })),
    copyText: vi.fn(async () => {}),
    revealInFinder: vi.fn(async () => {}),
    bots: vi.fn(async () => []),
    botProfiles: vi.fn(async () => []),
    onConn: vi.fn(() => () => {}),
    ...extra
  } as unknown as NissoApi
  window.nisso = api
  const nav: Nav = { route: 'apps', navigate: vi.fn(), openSession: vi.fn(), openBot: vi.fn(), openFile: vi.fn(), consumeReveal: vi.fn() }
  render(
    <NavProvider value={nav}>
      <PaneHostProvider value={{ open } as unknown as PaneHost}>
        <PublishedAppsPage />
      </PaneHostProvider>
    </NavProvider>
  )
  return { api, nav, open }
}

beforeEach(() => clearArtifactsCache())

test("Artifacts moved here: the bot's artifacts are listed by kind with counts, the kind chips filter them", async () => {
  setup()
  expect(await screen.findByRole('region', { name: 'HTML' })).toBeInTheDocument()
  expect(screen.getByRole('region', { name: 'Files' })).toBeInTheDocument()
  expect(screen.getByRole('region', { name: 'Links' })).toBeInTheDocument()
  expect(screen.getByRole('region', { name: 'Code' })).toBeInTheDocument()
  const chips = screen.getByRole('group', { name: 'Type' })
  expect(within(chips).getByRole('button', { name: /^All 4$/ })).toBeInTheDocument()
  await userEvent.click(within(chips).getByRole('button', { name: /^Links/ }))
  expect(screen.queryByRole('region', { name: 'HTML' })).toBeNull()
  expect(screen.getByRole('region', { name: 'Links' })).toBeInTheDocument()
})

test('By type flips to By conversation: sections are the conversations', async () => {
  setup()
  await screen.findByRole('region', { name: 'HTML' })
  await userEvent.click(screen.getByRole('button', { name: /By type/ }))
  expect(await screen.findByRole('region', { name: 'Calculator' })).toBeInTheDocument()
  expect(screen.getByRole('region', { name: 'FB ad' })).toBeInTheDocument()
})

test('Apps hides the artifacts and the chips, Artifacts hides the apps section', async () => {
  setup({ appsList: vi.fn(async () => [{ slug: 'a', title: 'Egy app', profile: 'default', createdAt: 1, updatedAt: 1, currentVersion: 1, versions: [], url: null, thumbnail: null, installed: false }]) })
  await screen.findByRole('region', { name: 'HTML' })
  expect(screen.getByRole('region', { name: 'Apps' })).toBeInTheDocument()
  await userEvent.click(screen.getByRole('button', { name: 'Apps' }))
  expect(screen.queryByRole('region', { name: 'HTML' })).toBeNull()
  expect(screen.queryByRole('group', { name: 'Type' })).toBeNull()
  await userEvent.click(screen.getByRole('button', { name: 'Artifacts' }))
  expect(screen.queryByRole('region', { name: 'Apps' })).toBeNull()
  expect(screen.getByRole('region', { name: 'HTML' })).toBeInTheDocument()
})

test('clicking an artifact shows its preview; Open opens it in the pane, In a new column in a new column', async () => {
  const { open } = setup()
  await screen.findByRole('region', { name: 'Links' })
  await userEvent.click(within(screen.getByRole('region', { name: 'Links' })).getByRole('button', { name: 'localhost:5173/pricelist' }))
  const panel = await screen.findByRole('complementary', { name: 'localhost:5173/pricelist · preview' })
  expect(within(panel).getByText('Local page: opens in the panel.')).toBeInTheDocument()
  expect(within(panel).getByText('FB ad')).toBeInTheDocument()
  await userEvent.click(within(panel).getByRole('button', { name: 'Open' }))
  expect(open).toHaveBeenCalledWith(expect.objectContaining({ kind: 'url' }), { newColumn: false })
  await userEvent.click(within(panel).getByRole('button', { name: 'New column ⌘' }))
  expect(open).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'url' }), { newColumn: true })
})

test('a row\'s hover buttons open in a new column and copy', async () => {
  const { open, api } = setup()
  const row = await screen.findByRole('button', { name: 'localhost:5173/pricelist' })
  await userEvent.click(within(row).getByRole('button', { name: 'Open in a new column' }))
  expect(open).toHaveBeenCalledWith(expect.objectContaining({ kind: 'url' }), { newColumn: true })
  await userEvent.click(within(row).getByRole('button', { name: 'Copy' }))
  expect(api.copyText).toHaveBeenCalledWith('http://localhost:5173/pricelist')
})

test('a file artifact previews its first lines and can be shown in Finder', async () => {
  const { api } = setup()
  await userEvent.click(await screen.findByRole('button', { name: 'text.md' }))
  const panel = await screen.findByRole('complementary', { name: 'text.md · preview' })
  expect(await within(panel).findByText(/first row/)).toBeInTheDocument()
  await userEvent.click(within(panel).getByRole('button', { name: 'In Finder' }))
  expect(api.revealInFinder).toHaveBeenCalledWith('~/Documents/h/text.md')
})

test('the profile select reloads the artifacts of that bot', async () => {
  const { api } = setup()
  await screen.findByRole('region', { name: 'HTML' })
  await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Profile' }), 'seo')
  await waitFor(() => expect(api.adminRecentArtifactsSource).toHaveBeenCalledWith(undefined, 'seo'))
})

test('artifacts that cannot be loaded say so, the apps stay', async () => {
  setup({ adminRecentArtifactsSource: vi.fn().mockRejectedValue(new Error('x')), appsList: vi.fn(async () => [{ slug: 'a', title: 'Egy app', profile: 'default', createdAt: 1, updatedAt: 1, currentVersion: 1, versions: [], url: null, thumbnail: null, installed: false }]) })
  expect(await screen.findByText('Artifacts are not available right now.')).toBeInTheDocument()
  expect(screen.getByRole('article', { name: 'Egy app' })).toBeInTheDocument()
})

test('no apps and no artifacts: the empty state', async () => {
  setup({ adminRecentArtifactsSource: vi.fn(async () => []) })
  expect(await screen.findByRole('status', { name: 'No published app' })).toBeInTheDocument()
})
