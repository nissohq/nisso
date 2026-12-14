import { useState } from 'react'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { AdminProfile, AdminSkill, MemoryEntry } from '../../shared/admin'
import type { NissoApi } from '../../shared/ipc'
import { ManagedProfileContext } from './ManagedProfile'
import { MemorySourceTab } from './MemorySourceTab'
import { ProfileSelect } from './ProfileSelect'
import { SkillsTab } from './SkillsTab'
import { UnsavedEditsContext, useUnsavedEditsState } from './UnsavedEdits'

const prof = (name: string): AdminProfile => ({ name, displayName: name, isDefault: name === 'default', model: null, provider: null, skillCount: 0, description: null })
const SKILL: AdminSkill = { name: 'git-flow', description: 'd', category: 'dev', enabled: true, locked: false, usage: 1, provenance: 'agent' }
const MEM: MemoryEntry = { id: 'memory:memory:0:abcdef', label: 'Short answers', source: 'memory', timestamp: null, pinned: false }
const MSG = 'Your unsaved changes will be lost. Switch?'

/** A settings section under the profile picker, as the settings pages put them together. */
function Page({ tab }: { tab: 'skills' | 'memory' }) {
  const [profile, setProfile] = useState('default')
  const unsaved = useUnsavedEditsState()
  return (
    <ManagedProfileContext.Provider value={{ profile, setProfile }}>
      <UnsavedEditsContext.Provider value={unsaved}>
        <div data-testid="head">
          <ProfileSelect compact label="Active profile" />
        </div>
        {tab === 'skills' ? <SkillsTab /> : <MemorySourceTab />}
      </UnsavedEditsContext.Provider>
    </ManagedProfileContext.Provider>
  )
}

function mountPage(tab: 'skills' | 'memory') {
  const api = {
    adminProfiles: vi.fn(async () => [prof('default'), prof('marketing')]),
    adminSkills: vi.fn(async () => [SKILL]),
    adminSkillContent: vi.fn(async (name: string) => ({ name, content: '---\nname: git-flow\n---\nSmall commits.', path: '/x' })),
    adminMemoryEntries: vi.fn(async () => [MEM]),
    adminMemoryEntry: vi.fn(async (id: string) => ({ id, label: 'l', content: 'Short answers' })),
    adminModelInfo: vi.fn(async () => ({ model: 'm', provider: 'p', effectiveContextLength: 1, capabilities: {} })),
    adminModelOptions: vi.fn(async () => ({ model: 'm', provider: 'p', providers: [] })),
    getAppPrefs: vi.fn(async () => ({ launchAtLogin: false, launchAtLoginAvailable: true, notificationsEnabled: true }))
  }
  window.nisso = api as unknown as NissoApi
  render(<Page tab={tab} />)
  return api
}

const header = () => within(screen.getByTestId('head'))

afterEach(() => window.localStorage.clear())

test('no unsaved edits: the header switch applies at once', async () => {
  const api = mountPage('skills')
  await screen.findAllByRole('option', { name: 'marketing' })
  fireEvent.change(header().getByLabelText('Active profile'), { target: { value: 'marketing' } })
  await waitFor(() => expect(api.adminSkills).toHaveBeenCalledWith('marketing'))
  expect(screen.queryByText(MSG)).toBeNull()
})

test('unsaved skill edit: the header switch asks first; Cancel keeps, Yes switches', async () => {
  const api = mountPage('skills')
  fireEvent.click(await screen.findByText('git-flow'))
  fireEvent.click(await screen.findByRole('button', { name: 'Edit' }))
  fireEvent.change(screen.getByLabelText('SKILL.md'), { target: { value: 'rewritten' } })
  await screen.findAllByRole('option', { name: 'marketing' })
  const sel = header().getByLabelText('Active profile')
  fireEvent.change(sel, { target: { value: 'marketing' } })
  const row = screen.getByRole('group', { name: 'Confirmation' })
  expect(within(row).getByText(MSG)).toBeInTheDocument()
  expect(sel).toHaveValue('default')
  expect(api.adminSkills).not.toHaveBeenCalledWith('marketing')
  fireEvent.click(within(row).getByRole('button', { name: 'Cancel' }))
  expect(screen.queryByText(MSG)).toBeNull()
  expect(screen.getByLabelText('SKILL.md')).toHaveValue('rewritten')
  fireEvent.change(sel, { target: { value: 'marketing' } })
  fireEvent.click(within(screen.getByRole('group', { name: 'Confirmation' })).getByRole('button', { name: 'Yes' }))
  await waitFor(() => expect(api.adminSkills).toHaveBeenCalledWith('marketing'))
  expect(sel).toHaveValue('marketing')
  expect(screen.queryByLabelText('SKILL.md')).toBeNull()
})

test('an editor opened but unchanged does not ask', async () => {
  const api = mountPage('skills')
  fireEvent.click(await screen.findByText('git-flow'))
  fireEvent.click(await screen.findByRole('button', { name: 'Edit' }))
  await screen.findAllByRole('option', { name: 'marketing' })
  fireEvent.change(header().getByLabelText('Active profile'), { target: { value: 'marketing' } })
  await waitFor(() => expect(api.adminSkills).toHaveBeenCalledWith('marketing'))
  expect(screen.queryByText(MSG)).toBeNull()
})

test('unsaved memory edit: the header switch asks first', async () => {
  const api = mountPage('memory')
  fireEvent.click(await screen.findByText('Short answers'))
  fireEvent.click(await screen.findByRole('button', { name: 'Edit' }))
  fireEvent.change(screen.getByLabelText('Memory'), { target: { value: 'else' } })
  await screen.findAllByRole('option', { name: 'marketing' })
  fireEvent.change(header().getByLabelText('Active profile'), { target: { value: 'marketing' } })
  expect(screen.getByText(MSG)).toBeInTheDocument()
  expect(api.adminMemoryEntries).not.toHaveBeenCalledWith('marketing')
  fireEvent.click(screen.getByRole('button', { name: 'Yes' }))
  await waitFor(() => expect(api.adminMemoryEntries).toHaveBeenCalledWith('marketing'))
})

test('cancelling the editor clears the unsaved state', async () => {
  const api = mountPage('memory')
  fireEvent.click(await screen.findByText('Short answers'))
  fireEvent.click(await screen.findByRole('button', { name: 'Edit' }))
  fireEvent.change(screen.getByLabelText('Memory'), { target: { value: 'else' } })
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  await screen.findAllByRole('option', { name: 'marketing' })
  fireEvent.change(header().getByLabelText('Active profile'), { target: { value: 'marketing' } })
  await waitFor(() => expect(api.adminMemoryEntries).toHaveBeenCalledWith('marketing'))
  expect(screen.queryByText(MSG)).toBeNull()
})

test('the settings-tab ProfileSelect asks too when the context is dirty', async () => {
  const setProfile = vi.fn()
  window.nisso = { adminProfiles: vi.fn(async () => [prof('default'), prof('marketing')]) } as unknown as NissoApi
  render(
    <ManagedProfileContext.Provider value={{ profile: 'default', setProfile }}>
      <UnsavedEditsContext.Provider value={{ dirty: true, mark: () => {} }}>
        <ProfileSelect />
      </UnsavedEditsContext.Provider>
    </ManagedProfileContext.Provider>
  )
  await screen.findByRole('option', { name: 'marketing' })
  fireEvent.change(screen.getByLabelText('Profile'), { target: { value: 'marketing' } })
  expect(setProfile).not.toHaveBeenCalled()
  fireEvent.click(within(screen.getByRole('group', { name: 'Confirmation' })).getByRole('button', { name: 'Yes' }))
  expect(setProfile).toHaveBeenCalledWith('marketing')
})
