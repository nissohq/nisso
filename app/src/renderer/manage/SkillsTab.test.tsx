import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { AdminSkill } from '../../shared/admin'
import type { NissoApi } from '../../shared/ipc'
import { ManagedProfileContext } from './ManagedProfile'
import { SkillsTab } from './SkillsTab'

const skill = (name: string, extra: Partial<AdminSkill> = {}): AdminSkill => ({
  name, description: `${name} description`, category: 'dev', enabled: true, locked: false, usage: 3, provenance: 'agent', ...extra
})
const SKILLS = [skill('git-flow'), skill('pdf', { category: 'documents', usage: 9 }), skill('billing', { category: 'finance', enabled: false })]
const DOC = '---\nname: git-flow\n---\n\n# Git flow guide\n\nSmall commits.'

function mount(over: Record<string, unknown> = {}) {
  const api = {
    adminSkills: vi.fn(async () => SKILLS),
    adminSkillContent: vi.fn(async (name: string) => ({ name, content: DOC, path: '/x' })),
    adminSetSkillEnabled: vi.fn(async () => {}),
    adminSaveSkillContent: vi.fn(async () => {}),
    ...over
  }
  window.nisso = api as unknown as NissoApi
  render(<SkillsTab />)
  return api
}

test('lists skills grouped by category with search', async () => {
  mount()
  expect(await screen.findByText('git-flow')).toBeInTheDocument()
  expect(screen.getByText('documents')).toBeInTheDocument()
  expect(screen.getByText('finance')).toBeInTheDocument()
  expect(screen.getByText('pdf description')).toBeInTheDocument()
  fireEvent.change(screen.getByPlaceholderText('Search…'), { target: { value: 'pdf' } })
  await waitFor(() => expect(screen.queryByText('git-flow')).toBeNull())
  expect(screen.getByText('pdf')).toBeInTheDocument()
  expect(screen.queryByText('finance')).toBeNull()
  fireEvent.change(screen.getByPlaceholderText('Search…'), { target: { value: 'zzz' } })
  expect(await screen.findByText('No results.')).toBeInTheDocument()
})

test('toggle calls adminSetSkillEnabled optimistically and rolls back on failure', async () => {
  const api = mount()
  const sw = await screen.findByRole('switch', { name: 'Enabled: git-flow' })
  expect(sw).toHaveAttribute('aria-checked', 'true')
  fireEvent.click(sw)
  expect(sw).toHaveAttribute('aria-checked', 'false')
  expect(api.adminSetSkillEnabled).toHaveBeenCalledWith('git-flow', false, 'default')
  await act(async () => {})

  api.adminSetSkillEnabled.mockRejectedValueOnce(new Error("Error invoking remote method 'x': Error: [http] did not work"))
  fireEvent.click(screen.getByRole('switch', { name: 'Enabled: billing' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('did not work')
  expect(screen.getByRole('switch', { name: 'Enabled: billing' })).toHaveAttribute('aria-checked', 'false')
})

async function openEditor() {
  fireEvent.click(await screen.findByText('git-flow'))
  expect(await screen.findByText('Git flow guide')).toBeInTheDocument()
  expect(screen.queryByText(/name: git-flow/)).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
  return screen.getByLabelText('SKILL.md') as HTMLTextAreaElement
}

test('edit requires confirm then saves', async () => {
  const api = mount()
  const ta = await openEditor()
  expect(ta.value).toBe(DOC)
  fireEvent.change(ta, { target: { value: DOC + '\nNew line.' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  expect(api.adminSaveSkillContent).not.toHaveBeenCalled()
  const row = screen.getByRole('group', { name: 'Confirmation' })
  expect(within(row).getByText("Are you sure? This changes the bot's settings.")).toBeInTheDocument()
  fireEvent.click(within(row).getByRole('button', { name: 'Yes' }))
  await waitFor(() => expect(api.adminSaveSkillContent).toHaveBeenCalledWith('git-flow', DOC + '\nNew line.', DOC, 'default'))
  await waitFor(() => expect(screen.queryByLabelText('SKILL.md')).toBeNull())
  expect(api.adminSkillContent).toHaveBeenCalledTimes(2)
})

test('save failure keeps editor content and shows error; conflict reload keeps the edit and refreshes the base', async () => {
  const save = vi.fn().mockRejectedValueOnce(new Error("Error invoking remote method 'x': Error: [conflict] It changed meanwhile.")).mockResolvedValue(undefined)
  let content = DOC
  const api = mount({ adminSaveSkillContent: save, adminSkillContent: vi.fn(async (name: string) => ({ name, content, path: '/x' })) })
  const ta = await openEditor()
  fireEvent.change(ta, { target: { value: 'own text' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  fireEvent.click(screen.getByRole('button', { name: 'Yes' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('It changed meanwhile.')
  expect((screen.getByLabelText('SKILL.md') as HTMLTextAreaElement).value).toBe('own text')
  content = 'NEW BASE'
  fireEvent.click(screen.getByRole('button', { name: 'Reload' }))
  expect(await screen.findByText(/your edited text was kept/)).toBeInTheDocument()
  expect((screen.getByLabelText('SKILL.md') as HTMLTextAreaElement).value).toBe('own text')
  expect(api.adminSkillContent).toHaveBeenCalledTimes(2)
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  fireEvent.click(screen.getByRole('button', { name: 'Yes' }))
  await waitFor(() => expect(save).toHaveBeenLastCalledWith('git-flow', 'own text', 'NEW BASE', 'default'))
})

test('Save is disabled while the text equals the loaded content', async () => {
  mount()
  const ta = await openEditor()
  expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
  fireEvent.change(ta, { target: { value: DOC + 'x' } })
  expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled()
})

test('locked skill has no edit button and shows a lock', async () => {
  mount({ adminSkills: vi.fn(async () => [skill('git-flow', { locked: true })]) })
  fireEvent.click(await screen.findByText('git-flow'))
  await screen.findByText('Git flow guide')
  expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull()
  expect(screen.getByRole('img', { name: 'Locked' })).toBeInTheDocument()
})

test('failed list shows Unavailable.', async () => {
  mount({ adminSkills: vi.fn().mockRejectedValue(new Error('down')) })
  expect(await screen.findByText('Unavailable.')).toBeInTheDocument()
})

function mountProfiles(api: Record<string, unknown>) {
  window.nisso = api as unknown as NissoApi
  const ui = (profile: string) => (
    <ManagedProfileContext.Provider value={{ profile, setProfile: () => {} }}>
      <SkillsTab />
    </ManagedProfileContext.Provider>
  )
  const view = render(ui('default'))
  return (p: string) => view.rerender(ui(p))
}

test('profile switch makes the old rows unclickable', async () => {
  const setEnabled = vi.fn(async () => {})
  const adminSkills = vi.fn((p: string) => (p === 'default' ? Promise.resolve(SKILLS) : new Promise<AdminSkill[]>(() => {})))
  const setProfile = mountProfiles({ adminSkills, adminSetSkillEnabled: setEnabled, adminSkillContent: vi.fn() })
  await screen.findByRole('switch', { name: 'Enabled: git-flow' })
  setProfile('bot')
  expect(screen.queryByRole('switch')).toBeNull()
  expect(screen.queryByText('git-flow')).toBeNull()
  expect(setEnabled).not.toHaveBeenCalled()
})

test('a failed toggle after a profile switch does not touch the new list', async () => {
  let fail!: (e: Error) => void
  const setEnabled = vi.fn(() => new Promise<void>((_, rej) => (fail = rej)))
  const adminSkills = vi.fn(async () => SKILLS)
  const setProfile = mountProfiles({ adminSkills, adminSetSkillEnabled: setEnabled, adminSkillContent: vi.fn() })
  fireEvent.click(await screen.findByRole('switch', { name: 'Enabled: git-flow' }))
  setProfile('bot')
  const sw = await screen.findByRole('switch', { name: 'Enabled: git-flow' })
  expect(sw).toHaveAttribute('aria-checked', 'true')
  await act(async () => fail(new Error('[http] x')))
  expect(screen.getByRole('switch', { name: 'Enabled: git-flow' })).toHaveAttribute('aria-checked', 'true')
  expect(screen.queryByRole('alert')).toBeNull()
  expect(screen.getByRole('switch', { name: 'Enabled: git-flow' })).toBeEnabled()
})

test('the switch is disabled while its write is pending', async () => {
  let done!: () => void
  const setEnabled = vi.fn(() => new Promise<void>((res) => (done = res)))
  mount({ adminSetSkillEnabled: setEnabled })
  const sw = await screen.findByRole('switch', { name: 'Enabled: git-flow' })
  fireEvent.click(sw)
  expect(sw).toBeDisabled()
  fireEvent.click(sw)
  expect(setEnabled).toHaveBeenCalledTimes(1)
  await act(async () => done())
  expect(sw).toBeEnabled()
})

test('a null list (fallback handlers) shows Unavailable., not No skills.', async () => {
  mount({ adminSkills: vi.fn(async () => null) })
  expect(await screen.findByText('Unavailable.')).toBeInTheDocument()
  expect(screen.queryByText('No skills.')).toBeNull()
})
