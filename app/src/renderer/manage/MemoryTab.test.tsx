import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { MemoryEntry } from '../../shared/admin'
import type { NissoApi } from '../../shared/ipc'
import { ManagedProfileContext } from './ManagedProfile'
import { MemoryTab } from './MemoryTab'

const entry = (i: number, label: string, source = 'memory'): MemoryEntry => ({ id: `memory:${source}:${i}:fp${i}`, label, source, timestamp: 1767225600 + i, pinned: false })
const ENTRIES = [entry(0, 'Anna likes short answers'), entry(1, 'Write in English', 'profile'), entry(2, 'Ask for the Docker compose names')]

function mount(over: Record<string, unknown> = {}) {
  let list = ENTRIES
  const api = {
    adminMemoryEntries: vi.fn(async () => list),
    adminMemoryEntry: vi.fn(async (id: string) => ({ id, label: 'l', content: `Full text ${id}` })),
    adminSaveMemory: vi.fn(async () => {}),
    adminDeleteMemory: vi.fn(async (id: string) => { list = list.filter((e) => e.id !== id) }),
    ...over
  }
  window.nisso = api as unknown as NissoApi
  render(<MemoryTab />)
  return api
}

test('filters memory entries by search text', async () => {
  mount()
  expect(await screen.findByText('Anna likes short answers')).toBeInTheDocument()
  expect(screen.getAllByText('MEMORY.md')).toHaveLength(2)
  expect(screen.getAllByText('USER.md')).toHaveLength(1)
  fireEvent.change(screen.getByPlaceholderText('Search…'), { target: { value: 'english' } })
  await waitFor(() => expect(screen.queryByText('Ask for the Docker compose names')).toBeNull())
  expect(screen.getByText('Write in English')).toBeInTheDocument()
  fireEvent.change(screen.getByPlaceholderText('Search…'), { target: { value: 'zzz' } })
  expect(await screen.findByText('No results.')).toBeInTheDocument()
})

test('shows the date in the format of the UI language', async () => {
  mount()
  await screen.findByText('Write in English')
  expect(screen.getAllByText(new Date(1767225600 * 1000).toLocaleDateString('en-US', { year: 'numeric', month: '2-digit', day: '2-digit' })).length).toBeGreaterThan(0)
})

test('edit and delete require confirm', async () => {
  const api = mount()
  fireEvent.click(await screen.findByText('Write in English'))
  expect(await screen.findByText('Full text memory:profile:1:fp1')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
  const ta = screen.getByLabelText('Memory') as HTMLTextAreaElement
  fireEvent.change(ta, { target: { value: 'new text' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  expect(api.adminSaveMemory).not.toHaveBeenCalled()
  const row = screen.getByRole('group', { name: 'Confirmation' })
  fireEvent.click(within(row).getByRole('button', { name: 'Yes' }))
  await waitFor(() => expect(api.adminSaveMemory).toHaveBeenCalledWith('memory:profile:1:fp1', 'new text', 'default'))
  await waitFor(() => expect(screen.queryByLabelText('Memory')).toBeNull())
  expect(api.adminMemoryEntries).toHaveBeenCalledTimes(2)

  // the mock list keeps the old label, so no entry matches the saved text and the selection clears
  fireEvent.click(await screen.findByText('Write in English'))
  fireEvent.click(await screen.findByRole('button', { name: 'Delete' }))
  expect(api.adminDeleteMemory).not.toHaveBeenCalled()
  fireEvent.click(within(screen.getByRole('group', { name: 'Confirmation' })).getByRole('button', { name: 'Yes' }))
  await waitFor(() => expect(api.adminDeleteMemory).toHaveBeenCalledWith('memory:profile:1:fp1', 'default'))
  await waitFor(() => expect(screen.queryByText('Write in English')).toBeNull())
  expect(screen.getByText('Anna likes short answers')).toBeInTheDocument()
})

test('save failure shows the error and keeps the editor', async () => {
  mount({ adminSaveMemory: vi.fn().mockRejectedValue(new Error("Error invoking remote method 'x': Error: [notfound] Outdated entry.")) })
  fireEvent.click(await screen.findByText('Write in English'))
  await screen.findByText(/Full text/)
  fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
  fireEvent.change(screen.getByLabelText('Memory'), { target: { value: 'changed text' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  fireEvent.click(screen.getByRole('button', { name: 'Yes' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('Outdated entry.')
  expect(screen.getByLabelText('Memory')).toBeInTheDocument()
})

test('windows the list above 300 entries', async () => {
  const many = Array.from({ length: 1000 }, (_, i) => entry(i, `Entry ${i}`))
  mount({ adminMemoryEntries: vi.fn(async () => many) })
  await screen.findByText('Entry 0')
  const rendered = document.querySelectorAll('.mem-row').length
  expect(rendered).toBeGreaterThan(5)
  expect(rendered).toBeLessThan(120)
  expect(screen.queryByText('Entry 900')).toBeNull()
  const scroller = document.querySelector('.mem-scroll') as HTMLElement
  scroller.scrollTop = 900 * 44
  await act(async () => { fireEvent.scroll(scroller) })
  expect(await screen.findByText('Entry 900')).toBeInTheDocument()
  expect(screen.queryByText('Entry 0')).toBeNull()
})

test('failed list shows Unavailable.', async () => {
  mount({ adminMemoryEntries: vi.fn().mockRejectedValue(new Error('down')) })
  expect(await screen.findByText('Unavailable.')).toBeInTheDocument()
})

function mountProfiles(api: Record<string, unknown>) {
  window.nisso = api as unknown as NissoApi
  const ui = (profile: string) => (
    <ManagedProfileContext.Provider value={{ profile, setProfile: () => {} }}>
      <MemoryTab />
    </ManagedProfileContext.Provider>
  )
  const view = render(ui('default'))
  return (p: string) => view.rerender(ui(p))
}

test('profile switch drops the old rows and the open detail, so no write can reach the new profile', async () => {
  const del = vi.fn(async () => {})
  const adminMemoryEntries = vi.fn((p: string) => (p === 'default' ? Promise.resolve(ENTRIES) : new Promise<MemoryEntry[]>(() => {})))
  const setProfile = mountProfiles({
    adminMemoryEntries,
    adminMemoryEntry: vi.fn(async (id: string) => ({ id, label: 'l', content: `Full text ${id}` })),
    adminSaveMemory: vi.fn(),
    adminDeleteMemory: del
  })
  fireEvent.click(await screen.findByText('Anna likes short answers'))
  expect(await screen.findByRole('button', { name: 'Delete' })).toBeInTheDocument()
  setProfile('bot')
  expect(screen.queryByText('Anna likes short answers')).toBeNull()
  expect(screen.queryByRole('button', { name: 'Delete' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull()
  expect(del).not.toHaveBeenCalled()
})

test('identical text in MEMORY.md and USER.md selects only the clicked entry', async () => {
  const dup = [entry(0, 'The same'), { ...entry(1, 'The same', 'profile'), id: 'memory:profile:1:fp0' }]
  const api = mount({ adminMemoryEntries: vi.fn(async () => dup) })
  const rows = await screen.findAllByText('The same')
  fireEvent.click(rows[1])
  await screen.findByRole('button', { name: 'Delete' })
  expect(document.querySelectorAll('.mem-row[aria-current="true"]')).toHaveLength(1)
  expect(document.querySelectorAll('.mem-row')[1]).toHaveAttribute('aria-current', 'true')
  expect(api.adminMemoryEntry).toHaveBeenCalledWith('memory:profile:1:fp0', 'default')
})

test('selection survives a save (the id changes with the text)', async () => {
  let list = ENTRIES
  const api = mount({
    adminMemoryEntries: vi.fn(async () => list),
    adminSaveMemory: vi.fn(async () => {
      list = [ENTRIES[0], { ...ENTRIES[1], id: 'memory:profile:1:newfp', label: 'New text in front' }, ENTRIES[2]]
    })
  })
  fireEvent.click(await screen.findByText('Write in English'))
  await screen.findByRole('button', { name: 'Edit' })
  fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
  fireEvent.change(screen.getByLabelText('Memory'), { target: { value: 'New text in front\nand on' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  fireEvent.click(screen.getByRole('button', { name: 'Yes' }))
  await waitFor(() => expect(api.adminMemoryEntry).toHaveBeenCalledWith('memory:profile:1:newfp', 'default'))
  expect(await screen.findByRole('button', { name: 'Delete' })).toBeInTheDocument()
  expect(document.querySelector('.mem-row[aria-current="true"]')).toHaveTextContent('New text in front')
})

test('a delete clears the selection', async () => {
  mount()
  fireEvent.click(await screen.findByText('Write in English'))
  fireEvent.click(await screen.findByRole('button', { name: 'Delete' }))
  fireEvent.click(screen.getByRole('button', { name: 'Yes' }))
  expect(await screen.findByText('Pick an entry.')).toBeInTheDocument()
})

test('a notfound write error reloads the list', async () => {
  const api = mount({ adminSaveMemory: vi.fn().mockRejectedValue(new Error('[notfound] Elavult.')) })
  fireEvent.click(await screen.findByText('Write in English'))
  await screen.findByRole('button', { name: 'Edit' })
  fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
  fireEvent.change(screen.getByLabelText('Memory'), { target: { value: 'changed text' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  fireEvent.click(screen.getByRole('button', { name: 'Yes' }))
  await screen.findByRole('alert')
  await waitFor(() => expect(api.adminMemoryEntries).toHaveBeenCalledTimes(2))
})

test('a reload finishing after a profile switch does not overwrite the new profile', async () => {
  let release: (v: MemoryEntry[]) => void = () => {}
  const adminMemoryEntries = vi.fn((p: string) =>
    p === 'default' ? (adminMemoryEntries.mock.calls.length === 1 ? Promise.resolve(ENTRIES) : new Promise<MemoryEntry[]>((r) => (release = r))) : Promise.resolve([entry(9, 'Bot entry')])
  )
  const api = {
    adminMemoryEntries,
    adminMemoryEntry: vi.fn(async (id: string) => ({ id, label: 'l', content: 'x' })),
    adminSaveMemory: vi.fn(async () => {}),
    adminDeleteMemory: vi.fn(async () => {})
  }
  const setProfile = mountProfiles(api)
  fireEvent.click(await screen.findByText('Write in English'))
  fireEvent.click(await screen.findByRole('button', { name: 'Delete' }))
  fireEvent.click(screen.getByRole('button', { name: 'Yes' }))
  await waitFor(() => expect(adminMemoryEntries).toHaveBeenCalledTimes(2)) // post-delete reload, pending
  setProfile('bot')
  expect(await screen.findByText('Bot entry')).toBeInTheDocument()
  await act(async () => release(ENTRIES))
  expect(screen.getByText('Bot entry')).toBeInTheDocument()
  expect(screen.queryByText('Write in English')).toBeNull()
})

test('an old-profile reload that starts after the switch does not break the new profile load', async () => {
  let finishSave: () => void = () => {}
  let releaseBot: () => void = () => {}
  const adminMemoryEntries = vi.fn((p: string) =>
    p === 'default' ? Promise.resolve(ENTRIES) : new Promise<MemoryEntry[]>((r) => (releaseBot = () => r([entry(9, 'Bot entry')])))
  )
  const setProfile = mountProfiles({
    adminMemoryEntries,
    adminMemoryEntry: vi.fn(async (id: string) => ({ id, label: 'l', content: 'x' })),
    adminSaveMemory: vi.fn(() => new Promise<void>((r) => (finishSave = r))),
    adminDeleteMemory: vi.fn(async () => {})
  })
  fireEvent.click(await screen.findByText('Write in English'))
  await screen.findByRole('button', { name: 'Edit' })
  fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
  fireEvent.change(screen.getByLabelText('Memory'), { target: { value: 'changed text' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  fireEvent.click(screen.getByRole('button', { name: 'Yes' }))
  setProfile('bot')
  await act(async () => finishSave()) // the old afterWrite reload runs while the bot load is still pending
  await act(async () => releaseBot())
  expect(await screen.findByText('Bot entry')).toBeInTheDocument()
  expect(screen.queryByText('Write in English')).toBeNull()
})

test('after a save the longest matching label wins; ties clear the selection', async () => {
  let list = ENTRIES
  mount({
    adminMemoryEntries: vi.fn(async () => list),
    adminSaveMemory: vi.fn(async () => {
      list = [ENTRIES[0], { ...ENTRIES[1], id: 'memory:profile:1:a', label: 'Short' }, { ...ENTRIES[1], id: 'memory:profile:3:b', label: 'Short text made longer' }]
    })
  })
  fireEvent.click(await screen.findByText('Write in English'))
  await screen.findByRole('button', { name: 'Edit' })
  fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
  fireEvent.change(screen.getByLabelText('Memory'), { target: { value: 'Short text made longer\nmore' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  fireEvent.click(screen.getByRole('button', { name: 'Yes' }))
  await waitFor(() => expect(document.querySelector('.mem-row[aria-current="true"]')).toHaveTextContent('Short text made longer'))
})

test('a null list (fallback handlers) shows Unavailable., not No entries.', async () => {
  mount({ adminMemoryEntries: vi.fn(async () => null) })
  expect(await screen.findByText('Unavailable.')).toBeInTheDocument()
  expect(screen.queryByText('No entries.')).toBeNull()
})

test('Save is disabled while the text is unchanged', async () => {
  mount()
  fireEvent.click(await screen.findByText('Write in English'))
  await screen.findByText(/Full text/)
  fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
  const save = screen.getByRole('button', { name: 'Save' })
  expect(save).toBeDisabled()
  fireEvent.change(screen.getByLabelText('Memory'), { target: { value: 'else' } })
  expect(save).toBeEnabled()
  fireEvent.change(screen.getByLabelText('Memory'), { target: { value: 'Full text memory:profile:1:fp1' } })
  expect(save).toBeDisabled()
})

test('a delete that finishes after the user picked another entry keeps that selection', async () => {
  let finish!: () => void
  mount({ adminDeleteMemory: vi.fn(() => new Promise<void>((r) => (finish = r))) })
  fireEvent.click(await screen.findByText('Write in English'))
  fireEvent.click(await screen.findByRole('button', { name: 'Delete' }))
  fireEvent.click(within(screen.getByRole('group', { name: 'Confirmation' })).getByRole('button', { name: 'Yes' }))
  fireEvent.click(screen.getByText('Ask for the Docker compose names'))
  expect(await screen.findByText('Full text memory:memory:2:fp2')).toBeInTheDocument()
  await act(async () => finish())
  await act(async () => {})
  expect(screen.getByText('Full text memory:memory:2:fp2')).toBeInTheDocument()
  expect(screen.queryByText('Pick an entry.')).toBeNull()
})

test('cards (bot page): every entry has its own Delete, with a confirm', async () => {
  let list = ENTRIES
  const api = {
    adminMemoryEntries: vi.fn(async () => list),
    adminMemoryEntry: vi.fn(),
    adminSaveMemory: vi.fn(),
    adminDeleteMemory: vi.fn(async (id: string) => {
      list = list.filter((e) => e.id !== id)
    })
  }
  window.nisso = api as unknown as NissoApi
  render(
    <ManagedProfileContext.Provider value={{ profile: 'nim', setProfile: () => {} }}>
      <MemoryTab cards />
    </ManagedProfileContext.Provider>
  )
  fireEvent.click(await screen.findByRole('button', { name: 'Delete: Write in English' }))
  expect(api.adminDeleteMemory).not.toHaveBeenCalled()
  fireEvent.click(within(screen.getByRole('group', { name: 'Confirmation' })).getByRole('button', { name: 'Yes' }))
  await waitFor(() => expect(api.adminDeleteMemory).toHaveBeenCalledWith('memory:profile:1:fp1', 'nim'))
  await waitFor(() => expect(screen.queryByText('Write in English')).toBeNull())
  expect(api.adminMemoryEntry).not.toHaveBeenCalled()
})
