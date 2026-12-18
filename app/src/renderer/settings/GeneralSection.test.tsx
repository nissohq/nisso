import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { AppPrefs } from '../../shared/admin'
import type { NissoApi } from '../../shared/ipc'
import { ImportHost } from '../importer/ImportHost'
import { resetImportStore } from '../importer/importStore'
import { SettingsPage } from './SettingsPage'
import { resetSettingsSectionCache } from './sectionStore'
import { LEGACY_IDENTITY } from '../../shared/identity'

const PREFS: AppPrefs = {
  launchAtLogin: false,
  launchAtLoginAvailable: true,
  notificationsEnabled: true,
  briefTime: '08:00',
  hiddenBots: [], primaryBot: 'default',
  language: 'auto',
  languageResolved: 'hu',
  ownerName: 'Anna',
  documentRoots: [{ label: 'Nisso documents', path: '/Users/u/Documents/Nisso' }],
  engineMode: 'external', onboardingStatus: 'done', theme: 'system', edgeTab: true, edgeGlass: 0
}

function mount<O extends Record<string, unknown>>(over: O = {} as O) {
  const api = {
    adminProfiles: vi.fn(async () => []),
    getAppPrefs: vi.fn(async () => PREFS),
    setAppPrefs: vi.fn(async (p: object) => ({ ...PREFS, ...p })),
    pickFolder: vi.fn(async () => '/Volumes/work/papers'),
    mobileStatus: vi.fn(async () => ({ enabled: false, url: null, tailscale: {}, error: null })),
    bots: vi.fn(async () => []),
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

afterEach(() => {
  delete (window as unknown as { __NISSO_MOBILE__?: unknown }).__NISSO_MOBILE__
})

test('the language select offers Automatic / Magyar / English and saves the choice', async () => {
  const api = mount()
  const select = (await screen.findByRole('combobox', { name: 'Language' })) as HTMLSelectElement
  await waitFor(() => expect(select).not.toBeDisabled())
  expect(within(select).getAllByRole('option').map((o) => o.textContent)).toEqual(['Automatic', 'English', 'Magyar'])
  expect(select.value).toBe('auto')
  fireEvent.change(select, { target: { value: 'en' } })
  expect(api.setAppPrefs).toHaveBeenCalledWith({ language: 'en' })
})

test('the default bot of new conversations: an own one, or one that was lent', async () => {
  const id = 'remote:0123456789abcdef:aaaa000000000001'
  const api = mount({
    bots: vi.fn(async () => [{ name: 'default', displayName: 'Nisso' }, { name: 'sage', displayName: 'Sage' }]),
    guestConnections: vi.fn(async () => [{ id: '0123456789abcdef', state: 'live', hostName: 'Oscar', bots: [{ share: 'aaaa000000000001', name: 'Researcher', avatar: null }] }])
  })
  const select = (await screen.findByRole('combobox', { name: 'Default bot' })) as HTMLSelectElement
  await waitFor(() => expect(within(select).getAllByRole('option').map((o) => o.textContent)).toEqual(['Nisso', 'Sage', 'Researcher']))
  expect(select.value).toBe('default')
  fireEvent.change(select, { target: { value: id } })
  expect(api.setAppPrefs).toHaveBeenCalledWith({ newChatBot: { connection: '0123456789abcdef', share: 'aaaa000000000001' } })
  await waitFor(() => expect(select).toBeEnabled())
  expect(select.value).toBe(id)
  fireEvent.change(select, { target: { value: 'sage' } })
  expect(api.setAppPrefs).toHaveBeenCalledWith({ primaryBot: 'sage' })
})

test('bots answering each other: off until chosen, then saved and shown', async () => {
  const api = mount()
  const sw = await screen.findByRole('switch', { name: "Bots answer each other's questions" })
  await waitFor(() => expect(sw).toBeEnabled())
  expect(sw).toHaveAttribute('aria-checked', 'false')
  fireEvent.click(sw)
  expect(api.setAppPrefs).toHaveBeenCalledWith({ botsAnswerQuestions: true })
  await waitFor(() => expect(sw).toHaveAttribute('aria-checked', 'true'))
  await waitFor(() => expect(sw).toBeEnabled())
  fireEvent.click(sw)
  expect(api.setAppPrefs).toHaveBeenLastCalledWith({ botsAnswerQuestions: false })
})

test('the switch follows when the other machine changes it while the page is open', async () => {
  let push: (p: AppPrefs) => void = () => {}
  mount({ onAppPrefs: vi.fn((cb: (p: AppPrefs) => void) => ((push = cb), () => {})) })
  const sw = await screen.findByRole('switch', { name: "Bots answer each other's questions" })
  await waitFor(() => expect(sw).toBeEnabled())
  act(() => push({ ...PREFS, botsAnswerQuestions: true }))
  expect(sw).toHaveAttribute('aria-checked', 'true')
})

test('the owner name saves on blur, trimmed, and only when changed', async () => {
  const api = mount()
  const field = (await screen.findByRole('textbox', { name: 'How to address you' })) as HTMLInputElement
  await waitFor(() => expect(field.value).toBe('Anna'))
  fireEvent.change(field, { target: { value: '  Penny ' } })
  expect(api.setAppPrefs).not.toHaveBeenCalled()
  fireEvent.blur(field)
  expect(api.setAppPrefs).toHaveBeenCalledWith({ ownerName: 'Penny' })
  api.setAppPrefs.mockClear()
  fireEvent.blur(field)
  expect(api.setAppPrefs).not.toHaveBeenCalled()
})

test('document folders add through the folder picker and remove with ×', async () => {
  const api = mount()
  const list = await screen.findByRole('list', { name: 'Document folders' })
  await waitFor(() => expect(within(list).getByText('/Users/u/Documents/Nisso')).toBeInTheDocument())
  fireEvent.click(screen.getByRole('button', { name: 'Add document folder' }))
  await waitFor(() =>
    expect(api.setAppPrefs).toHaveBeenCalledWith({
      documentRoots: [
        { label: 'Nisso documents', path: '/Users/u/Documents/Nisso' },
        { label: 'papers', path: '/Volumes/work/papers' }
      ]
    })
  )
  expect(api.pickFolder).toHaveBeenCalledTimes(1)
  fireEvent.click(await screen.findByRole('button', { name: 'Remove /Users/u/Documents/Nisso' }))
  await waitFor(() => expect(api.setAppPrefs).toHaveBeenLastCalledWith({ documentRoots: [{ label: 'papers', path: '/Volumes/work/papers' }] }))
})

test('a cancelled picker changes nothing', async () => {
  const api = mount({ pickFolder: vi.fn(async () => null) })
  await screen.findByRole('list', { name: 'Document folders' })
  await waitFor(() => expect(screen.getByRole('button', { name: 'Add document folder' })).not.toBeDisabled())
  fireEvent.click(screen.getByRole('button', { name: 'Add document folder' }))
  await waitFor(() => expect(api.pickFolder).toHaveBeenCalled())
  expect(api.setAppPrefs).not.toHaveBeenCalled()
})

test('on the phone the section is read-only', async () => {
  ;(window as unknown as { __NISSO_MOBILE__?: unknown }).__NISSO_MOBILE__ = true
  mount()
  const select = await screen.findByRole('combobox', { name: 'Language' })
  await screen.findByText('/Users/u/Documents/Nisso')
  expect(select).toBeDisabled()
  expect(screen.getByRole('textbox', { name: 'How to address you' })).toBeDisabled()
  expect(screen.queryByRole('button', { name: 'Add document folder' })).toBeNull()
  expect(screen.queryByRole('button', { name: /^Remove/ })).toBeNull()
  expect(screen.getAllByText('Can only be changed on the Mac.').length).toBeGreaterThan(0)
})

test('re-run asks for confirmation then calls onboardingRestart', async () => {
  const onboardingRestart = vi.fn(async () => ({}))
  mount({ onboardingRestart })
  fireEvent.click(await screen.findByRole('button', { name: 'Run the setup again' }))
  const confirm = await screen.findByRole('group', { name: 'Confirmation' })
  expect(within(confirm).getByText(/The setup walks you through the settings again/)).toBeInTheDocument()
  fireEvent.click(within(confirm).getByRole('button', { name: 'Cancel' }))
  expect(onboardingRestart).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Run the setup again' }))
  fireEvent.click(within(await screen.findByRole('group', { name: 'Confirmation' })).getByRole('button', { name: 'Yes' }))
  await waitFor(() => expect(onboardingRestart).toHaveBeenCalledTimes(1))
})

test('the wizard re-run is hidden on mobile', async () => {
  ;(window as unknown as { __NISSO_MOBILE__?: unknown }).__NISSO_MOBILE__ = true
  mount({ onboardingRestart: vi.fn() })
  await screen.findByRole('combobox', { name: 'Language' })
  expect(screen.queryByRole('button', { name: 'Run the setup again' })).toBeNull()
})

test('launcher row only with legacy launchers; a click rewrites them and shows the count', async () => {
  const api = mount({ appsLegacyLaunchers: vi.fn(async () => 2), appsRelaunchers: vi.fn(async () => ({ rewritten: 2 })) })
  const btn = await screen.findByRole('button', { name: 'Update launchers' })
  expect(screen.getByText('Published app launchers')).toBeInTheDocument()
  expect(screen.getByText('Some launchers still use the old address.')).toBeInTheDocument()
  fireEvent.click(btn)
  await waitFor(() => expect(api.appsRelaunchers).toHaveBeenCalledTimes(1))
  expect(await screen.findByText('2 launchers updated.')).toBeInTheDocument()
})

test('no launcher row without legacy launchers (or without the method)', async () => {
  const api = mount({ appsLegacyLaunchers: vi.fn(async () => 0), appsRelaunchers: vi.fn() })
  await screen.findByRole('combobox', { name: 'Language' })
  await waitFor(() => expect(api.appsLegacyLaunchers).toHaveBeenCalled())
  expect(screen.queryByRole('button', { name: 'Update launchers' })).toBeNull()
  expect(screen.queryByText('Published app launchers')).toBeNull()
})

test('shows where the old data stayed', async () => {
  mount({ getAppPrefs: vi.fn(async () => ({ ...PREFS, migratedFrom: { from: '~/Library/Application Support/nisso', at: Date.UTC(2027, 0, 5, 12) } })) })
  const note = await screen.findByText(new RegExp(`^Taken over from the old ${LEGACY_IDENTITY.productName}, `))
  expect(note.textContent).toContain('· The old data stayed here: ~/Library/Application Support/nisso')
  expect(note.textContent).toContain('2027')
})

test('lists the permissions macOS asks again', async () => {
  mount({ getAppPrefs: vi.fn(async () => ({ ...PREFS, migratedFrom: { from: '~/x', at: 1 } })) })
  const list = await screen.findByRole('list', { name: 'macOS asks for these again' })
  expect(within(list).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['Screen Recording', 'Notifications', 'Automation'])
  expect(screen.getByText(/Turn off the old app's login item/)).toBeInTheDocument()
})

test('hidden without a marker', async () => {
  mount({ getAppPrefs: vi.fn(async () => ({ ...PREFS, migratedFrom: null })) })
  await screen.findByRole('combobox', { name: 'Language' })
  await waitFor(() => expect(screen.getByRole('textbox', { name: 'How to address you' })).toHaveValue('Anna'))
  expect(screen.queryByText(/Taken over from the old/)).toBeNull()
  expect(screen.queryByRole('list', { name: 'macOS asks for these again' })).toBeNull()
})

test('Escape on the re-run confirm is Cancel', async () => {
  const onboardingRestart = vi.fn(async () => ({}))
  mount({ onboardingRestart })
  fireEvent.click(await screen.findByRole('button', { name: 'Run the setup again' }))
  const confirm = await screen.findByRole('group', { name: 'Confirmation' })
  fireEvent.keyDown(within(confirm).getByRole('button', { name: 'Yes' }), { key: 'Escape' })
  expect(screen.queryByRole('group', { name: 'Confirmation' })).toBeNull()
  expect(onboardingRestart).not.toHaveBeenCalled()
})

describe('bringing things over from another assistant', () => {
  beforeEach(resetImportStore)
  const IDLE = { status: 'idle', waitingFor: null, phase: null, agent: null, done: 0, total: 0, result: null }
  const result = { agents: [{ id: 'default', name: 'Anna', bot: 'default', done: { skills: 2 }, skipped: [], warnings: [] }] }
  const importApi = (state: object) => ({
    importState: vi.fn(async () => state),
    onImportState: vi.fn(() => () => undefined),
    importCancel: vi.fn(async () => IDLE),
    importSources: vi.fn(async () => [])
  })

  test('the entry opens the choice, with a folder button', async () => {
    mount(importApi(IDLE))
    render(<ImportHost />)
    const group = await screen.findByRole('region', { name: 'Bring over from another assistant' })
    expect(within(group).queryByRole('button', { name: 'What the last import brought' })).toBeNull()
    fireEvent.click(within(group).getByRole('button', { name: 'Bring over from another assistant…' }))
    const dialog = await screen.findByRole('dialog', { name: 'Bring over from another assistant' })
    expect(await within(dialog).findByRole('button', { name: 'Choose folder…' })).toBeInTheDocument()
  })

  test('the last result can be read again', async () => {
    mount(importApi({ ...IDLE, status: 'done', result }))
    render(<ImportHost />)
    fireEvent.click(await screen.findByRole('button', { name: 'What the last import brought' }))
    expect(await screen.findByRole('dialog', { name: 'What came over?' })).toHaveTextContent('2 skill')
  })

  test('a run can be followed and stopped here', async () => {
    const api = mount(importApi({ ...IDLE, status: 'waiting', waitingFor: 'importer.diskFull', result }))
    const group = await screen.findByRole('region', { name: 'Bring over from another assistant' })
    expect(await within(group).findByText(/Free up some/)).toBeInTheDocument()
    fireEvent.click(within(group).getByRole('button', { name: 'Stop' }))
    fireEvent.click(within(group).getByRole('button', { name: 'Yes' }))
    await waitFor(() => expect(api.importCancel).toHaveBeenCalled())
  })

  test('not on the phone', async () => {
    ;(window as unknown as { __NISSO_MOBILE__?: unknown }).__NISSO_MOBILE__ = true
    mount(importApi(IDLE))
    await screen.findByRole('textbox', { name: 'How to address you' })
    expect(screen.queryByRole('region', { name: 'Bring over from another assistant' })).toBeNull()
  })
})

test('the kanban: on until the owner turns it off', async () => {
  const api = mount()
  const sw = await screen.findByRole('switch', { name: 'Kanban' })
  await waitFor(() => expect(sw).toBeEnabled())
  expect(sw).toHaveAttribute('aria-checked', 'true')
  fireEvent.click(sw)
  expect(api.setAppPrefs).toHaveBeenCalledWith({ kanban: false })
  await waitFor(() => expect(sw).toHaveAttribute('aria-checked', 'false'))
})
