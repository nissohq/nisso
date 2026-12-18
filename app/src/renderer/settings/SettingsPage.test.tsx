import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { AdminProfile, AppPrefs } from '../../shared/admin'
import type { NissoApi } from '../../shared/ipc'
import { NavProvider, type Nav } from '../shell/Nav'
import { SettingsPage } from './SettingsPage'
import { GROUPS, SECTIONS } from './sections'
import { openSettings, resetSettingsSectionCache, setSettingsSection } from './sectionStore'

const prof = (name: string, extra: Partial<AdminProfile> = {}): AdminProfile => ({
  name, displayName: name, isDefault: name === 'default', model: null, provider: null, skillCount: 0, description: null, ...extra
})
const PREFS: AppPrefs = {
  launchAtLogin: false, launchAtLoginAvailable: true, notificationsEnabled: true, briefTime: '08:00', hiddenBots: [], primaryBot: 'default',
  language: 'auto', languageResolved: 'hu', ownerName: 'Anna', documentRoots: [], engineMode: 'external', onboardingStatus: 'done', theme: 'system', edgeTab: true, edgeGlass: 0
}

function mount(over: Record<string, unknown> = {}) {
  const api = {
    adminProfiles: vi.fn(async () => [prof('default'), prof('nim', { displayName: 'Nim' })]),
    adminSkills: vi.fn(async () => []),
    adminMcpServers: vi.fn(async () => []),
    adminModelInfo: vi.fn(async () => ({ model: 'm1', provider: 'anthropic', effectiveContextLength: 200000, capabilities: {} })),
    adminModelOptions: vi.fn(async () => ({ model: 'm1', provider: 'anthropic', providers: [{ slug: 'anthropic', name: 'Anthropic', isCurrent: true, models: ['m1', 'm2'] }] })),
    getAppPrefs: vi.fn(async () => PREFS),
    setAppPrefs: vi.fn(async (p: object) => ({ ...PREFS, ...p })),
    mobileStatus: vi.fn(async () => ({ enabled: false, url: null, tailscale: {}, error: null })),
    mobileDevices: vi.fn(async () => []),
    onMobileDevicesChanged: vi.fn(() => () => {}),
    bots: vi.fn(async () => [{ name: 'default', displayName: 'Nisso', state: 'idle' }, { name: 'nim', displayName: 'Nim', state: 'idle' }]),
    botProfiles: vi.fn(async () => []),
    onConn: vi.fn(() => () => {}),
    inbox: vi.fn(async () => []),
    onInbox: vi.fn(() => () => {}),
    ...over
  }
  window.nisso = api as unknown as NissoApi
  render(<SettingsPage />)
  return api
}

beforeEach(() => {
  window.localStorage.clear()
  resetSettingsSectionCache()
})

test('the menu has the three groups with every design section, and no Artifacts', async () => {
  mount({ sharingAvailable: vi.fn(async () => true) })
  const menu = screen.getByRole('navigation', { name: 'Settings sections' })
  for (const g of GROUPS) expect(within(menu).getByText(g.label)).toBeInTheDocument()
  expect(SECTIONS.map((s) => s.label)).toEqual(['General', 'Model', 'Phone', 'Appearance', 'Engine', 'Home', 'Sharing', 'Updates', 'Skills', 'MCP', 'Memory', 'Vault', 'Bots and channels', 'Permissions', 'Usage'])
  expect(await within(menu).findByRole('button', { name: 'Sharing' })).toBeInTheDocument()
  for (const s of SECTIONS) expect(within(menu).getByRole('button', { name: s.label })).toBeInTheDocument()
  expect(within(menu).queryByText('Artifacts')).toBeNull()
  expect(within(menu).getByRole('button', { name: 'General' })).toHaveAttribute('aria-current', 'page')
})

test('picking a section shows its page and remembers it', async () => {
  mount()
  fireEvent.click(screen.getByRole('button', { name: 'Appearance' }))
  expect(await screen.findByRole('heading', { name: 'Appearance' })).toBeInTheDocument()
  expect(screen.getByRole('group', { name: 'Chat font size' })).toBeInTheDocument()
  expect(window.localStorage.getItem('nisso.settingsSection')).toBe('look')
})

test('profile pages carry the profile picker in the header, other pages a plain scope', async () => {
  mount()
  expect(await screen.findByRole('combobox', { name: 'Profile' })).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Vault' }))
  expect(screen.queryByRole('combobox', { name: 'Profile' })).toBeNull()
  expect(screen.getByText('Applies to every profile')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Phone' }))
  expect(document.querySelector('.st-scope')).toHaveTextContent('This Mac')
})

test('switching the profile reloads the profile-scoped pages', async () => {
  const api = mount()
  fireEvent.click(screen.getByRole('button', { name: 'Skills' }))
  await waitFor(() => expect(api.adminSkills).toHaveBeenCalledWith('default'))
  fireEvent.change(await screen.findByRole('combobox', { name: 'Profile' }), { target: { value: 'nim' } })
  await waitFor(() => expect(api.adminSkills).toHaveBeenCalledWith('nim'))
})

test('the menu search filters the sections and Enter opens the first match', () => {
  mount()
  const search = screen.getByRole('searchbox', { name: 'Search settings' })
  fireEvent.change(search, { target: { value: 'vau' } })
  const menu = screen.getByRole('navigation', { name: 'Settings sections' })
  expect(within(menu).getByRole('button', { name: 'Vault' })).toBeInTheDocument()
  expect(within(menu).queryByRole('button', { name: 'Model' })).toBeNull()
  fireEvent.change(search, { target: { value: 'zzz' } })
  expect(within(menu).getByText('No results.')).toBeInTheDocument()
  fireEvent.change(search, { target: { value: 'usag' } })
  fireEvent.keyDown(search, { key: 'Enter' })
  expect(screen.getByRole('heading', { name: 'Usage' })).toBeInTheDocument()
})

test('"/" focuses the menu search unless a field has the keyboard', () => {
  mount()
  const search = screen.getByRole('searchbox', { name: 'Search settings' })
  fireEvent.keyDown(document.body, { key: '/' })
  expect(search).toHaveFocus()
  ;(search as HTMLInputElement).blur()
  const sel = screen.getByLabelText('Active profile')
  sel.focus()
  fireEvent.keyDown(sel, { key: '/' })
  expect(search).not.toHaveFocus()
})

test('openSettings(nav, section) remembers the section and navigates to the settings route', () => {
  const navigate = vi.fn()
  openSettings({ navigate }, 'usage')
  expect(navigate).toHaveBeenCalledWith('settings')
  expect(window.localStorage.getItem('nisso.settingsSection')).toBe('usage')
})

test('a section chosen from outside is the one shown (a redirected usage route)', async () => {
  const nav = { route: 'settings', navigate: vi.fn() } as unknown as Nav
  act(() => setSettingsSection('usage'))
  window.nisso = {
    usage: vi.fn(async () => []),
    adminModelOptions: vi.fn(async () => ({ model: '', provider: '', providers: [] })),
    bots: vi.fn(async () => []),
    botProfiles: vi.fn(async () => []),
    onConn: vi.fn(() => () => {}),
    mobileStatus: vi.fn(async () => ({ enabled: false })),
    inbox: vi.fn(async () => []),
    onInbox: vi.fn(() => () => {})
  } as unknown as NissoApi
  render(
    <NavProvider value={nav}>
      <SettingsPage />
    </NavProvider>
  )
  expect(screen.getByRole('heading', { name: 'Usage' })).toBeInTheDocument()
  expect(await screen.findByText('No data for this period.')).toBeInTheDocument()
})

test('menu dots: phone on, a missing vault key asked for', async () => {
  mount({
    mobileStatus: vi.fn(async () => ({ enabled: true, url: 'http://x/', tailscale: {}, error: null })),
    inbox: vi.fn(async () => [{ key: 'k', kind: 'blocked', title: 't', who: 'nim', at: 1, signal: { type: 'vault-key', origin: 'x.com', reason: 'r' } }])
  })
  const menu = screen.getByRole('navigation', { name: 'Settings sections' })
  await waitFor(() => expect(within(menu).getByRole('button', { name: 'Phone' }).querySelector('.st-item-dot')).not.toBeNull())
  await waitFor(() => expect(within(menu).getByRole('button', { name: 'Vault' }).querySelector('.st-item-dot-warn')).not.toBeNull())
  expect(within(menu).getByRole('button', { name: 'Model' }).querySelector('.st-item-dot')).toBeNull()
})

test('Sharing is hidden until the app says that it has it', async () => {
  act(() => setSettingsSection('sharing'))
  const sharingAvailable = vi.fn(async () => false)
  mount({ sharingAvailable })
  await waitFor(() => expect(sharingAvailable).toHaveBeenCalled())
  expect(screen.queryByRole('button', { name: 'Sharing' })).toBeNull()
  expect(screen.getByRole('heading', { name: 'General' })).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'General' })).toHaveAttribute('aria-current', 'page')
})

test("Sharing has a tab for one's own bots and one for others'", async () => {
  act(() => setSettingsSection('sharing'))
  mount({ sharingAvailable: vi.fn(async () => true) })
  expect(await screen.findByRole('heading', { name: 'Sharing' })).toBeInTheDocument()
  const mine = screen.getByRole('button', { name: 'Shared by me' })
  const others = screen.getByRole('button', { name: 'Shared with me' })
  expect(mine).toHaveAttribute('aria-pressed', 'true')
  fireEvent.click(others)
  expect(others).toHaveAttribute('aria-pressed', 'true')
  expect(mine).toHaveAttribute('aria-pressed', 'false')
  expect(screen.getByRole('region', { name: "Others' bots" })).toBeInTheDocument()
})
