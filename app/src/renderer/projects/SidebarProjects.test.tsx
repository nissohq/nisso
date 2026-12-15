import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { SessionListItem } from '../../shared/chat'
import { encodeError } from '../../shared/i18n/errors'
import type { ProjectsState } from '../../shared/projects'
import { App } from '../App'
import { clearBotToast, currentBotToast } from '../bots/actions/toast'
import { mockChatApi } from '../chat/testApi'
import { FOLDERS_KEY } from './migrateFolders'
import { dataTransfer, project, projectsApi } from './testApi'

const now = Math.floor(Date.now() / 1000)
const row = (id: string, title: string, profile = 'default'): SessionListItem => ({ id, title, preview: null, lastActive: now - 60, source: 'desktop', profile })
const SHOP = project('p_1', 'Webshop')
const OFFICE = project('p_2', 'Office', { color: '#b3261e', waiting: 2 })
const OLD = project('p_3', 'Old one', { archived: true })

async function mount(init: Partial<ProjectsState> = {}, extra: Record<string, unknown> = {}) {
  const p = projectsApi({ projects: [SHOP, OFFICE, OLD], sessions: { 'default/s1': 'p_1' }, ...init })
  p.api.projectItems.mockImplementation((async (id: string) => ({ sessions: id === 'p_1' ? [row('s1', 'Gift box page')] : [], docs: [], tasks: [], jobs: [], apps: [], failed: [] })) as never)
  const m = mockChatApi({ title: null })
  Object.assign(m.api, {
    getConn: vi.fn(async () => ({ server: 'up', auth: 'signed-in' })),
    onConn: vi.fn(() => () => {}),
    inbox: vi.fn(async () => []),
    onInbox: vi.fn(() => () => {}),
    onOpenItem: vi.fn(() => () => {}),
    onOpenHome: vi.fn(() => () => {}),
    bots: vi.fn(async () => []),
    cronJobs: vi.fn(async () => []),
    getAppPrefs: vi.fn(async () => ({ hiddenBots: [] })),
    sessions: vi.fn(async () => [row('s1', 'Gift box page'), row('s2', 'Loose talk')]),
    ...p.api,
    ...extra
  })
  const view = render(<App />)
  await screen.findByRole('main')
  return { ...p, ...view }
}
const sidebar = () => within(screen.getByRole('navigation', { name: 'Sidebar' }))
const projects = () => within(sidebar().getByRole('region', { name: 'Projects' }))
const recent = async (name: string) => within(await sidebar().findByRole('group', { name: /Today|Yesterday/ })).findByRole('button', { name: new RegExp(name) })

beforeEach(() => {
  act(() => clearBotToast())
  localStorage.clear()
  window.history.replaceState(null, '', '/')
})

test('the active projects are above the recent conversations, and a dot marks one that waits for the owner', async () => {
  await mount()
  const shop = await sidebar().findByRole('button', { name: 'Webshop' })
  const office = projects().getByRole('button', { name: /^Office/ })
  expect(within(office).getByRole('img', { name: 'Waiting for you' })).toBeInTheDocument()
  expect(within(shop).queryByRole('img')).toBeNull()
  expect(sidebar().queryByRole('button', { name: /Old one/ })).toBeNull()
  expect(shop.compareDocumentPosition(sidebar().getByRole('button', { name: 'Recent conversations' })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
})

test('only the open project shows its conversations: on its page, and while one of them is open', async () => {
  const { api } = await mount()
  await userEvent.click(await sidebar().findByRole('button', { name: 'Webshop' }))
  expect(await screen.findByRole('heading', { name: 'Webshop' })).toBeInTheDocument()
  expect(window.location.hash).toBe('#/project/p_1/overview')
  const chat = await projects().findByRole('button', { name: /Gift box page/ })
  await userEvent.click(projects().getByRole('button', { name: /^Office/ }))
  expect(projects().queryByRole('button', { name: /Gift box page/ })).toBeNull()
  expect(await projects().findByText('No conversations yet')).toBeInTheDocument()
  expect(chat).not.toBeInTheDocument()
  await userEvent.click(await recent('Gift box page'))
  expect(await projects().findByRole('button', { name: /Gift box page/ })).toHaveAttribute('aria-current', 'true')
  expect(projects().getByRole('button', { name: 'Webshop' })).not.toHaveAttribute('aria-current')
  await userEvent.click(await recent('Loose talk'))
  expect(projects().queryByRole('button', { name: /Gift box page/ })).toBeNull()
  expect(api.projects.mock.calls.length).toBeLessThan(3)
})

test('the section closes and stays closed; its name leads to the list, the plus to a new project and its page', async () => {
  const { unmount } = await mount()
  await userEvent.click(await sidebar().findByRole('button', { name: 'Projects' }))
  expect(await screen.findByRole('heading', { name: 'Projects' })).toBeInTheDocument()
  await userEvent.click(sidebar().getByRole('button', { name: 'New project' }))
  await userEvent.type(await screen.findByRole('textbox', { name: 'Name' }), 'Second shop{Enter}')
  expect(await screen.findByRole('heading', { name: 'Second shop' })).toBeInTheDocument()
  await userEvent.click(sidebar().getByRole('button', { name: 'Hide projects' }))
  expect(projects().queryByRole('button', { name: 'Webshop' })).toBeNull()
  unmount()
  await mount()
  expect(await sidebar().findByRole('button', { name: 'Show projects' })).toBeInTheDocument()
  expect(projects().queryByRole('button', { name: 'Webshop' })).toBeNull()
})

test('a reload comes back to the page of the project, and any other page has no address', async () => {
  window.history.replaceState(null, '', '#/project/p_2/docs')
  await mount()
  expect(await screen.findByRole('heading', { name: 'Office' })).toBeInTheDocument()
  expect(window.location.hash).toBe('#/project/p_2/docs')
  await userEvent.click(sidebar().getByRole('button', { name: 'Home' }))
  expect(window.location.hash).toBe('')
})

test('a project that is gone leads to the list', async () => {
  window.history.replaceState(null, '', '#/project/p_9')
  await mount()
  expect(await screen.findByRole('heading', { name: 'Projects' })).toBeInTheDocument()
})

test('with the feature off there is nothing of it, also on a remembered page and in the menu', async () => {
  localStorage.setItem(FOLDERS_KEY, JSON.stringify(FOLDERS))
  window.history.replaceState(null, '', '#/projects')
  const { api } = await mount({ enabled: false, projects: [], foldersImported: false })
  await waitFor(() => expect(window.location.hash).toBe(''))
  expect(sidebar().queryByRole('region', { name: 'Projects' })).toBeNull()
  expect(sidebar().queryByText(/folders/)).toBeNull()
  fireEvent.contextMenu(await recent('Loose talk'))
  expect(screen.getByRole('menuitem', { name: 'Rename' })).toBeInTheDocument()
  expect(screen.queryByText('Move to project')).toBeNull()
  expect(await recent('Loose talk')).not.toHaveAttribute('draggable', 'true')
  expect(api.projectsImportFolders).not.toHaveBeenCalled()
})

test('a conversation is dragged onto a project; anything else is not taken', async () => {
  const { api } = await mount()
  const target = await sidebar().findByRole('button', { name: /^Office/ })
  const other = dataTransfer()
  other.setData('text/plain', 'x')
  expect(fireEvent.dragOver(target, { dataTransfer: other })).toBe(true)
  const drag = dataTransfer()
  fireEvent.dragStart(await recent('Loose talk'), { dataTransfer: drag })
  expect(fireEvent.dragOver(target, { dataTransfer: drag })).toBe(false)
  await act(async () => void fireEvent.drop(target, { dataTransfer: drag }))
  expect(api.projectLink).toHaveBeenCalledWith({ kind: 'session', key: 'default/s2' }, 'p_2')
  api.projectLink.mockRejectedValueOnce(new Error(encodeError('projects.moving')))
  await act(async () => void fireEvent.drop(target, { dataTransfer: drag }))
  expect(projects().getByRole('alert')).not.toBeEmptyDOMElement()
})

test('the menu of a conversation moves it into a project, into a new one, and out', async () => {
  const { api, state } = await mount()
  await sidebar().findByRole('button', { name: 'Webshop' })
  const menu = async (name: string) => fireEvent.contextMenu(await recent(name))
  await menu('Loose talk')
  expect(screen.getByText('Move to project')).toBeInTheDocument()
  expect(screen.getAllByRole('menuitemradio').map((i) => i.getAttribute('aria-checked'))).toEqual(['false', 'false'])
  expect(screen.queryByRole('menuitem', { name: 'Remove from project' })).toBeNull()
  await userEvent.click(screen.getByRole('menuitemradio', { name: 'Office' }))
  expect(state().sessions['default/s2']).toBe('p_2')

  await menu('Loose talk')
  expect(screen.getByRole('menuitemradio', { name: 'Office' })).toHaveAttribute('aria-checked', 'true')
  await userEvent.click(screen.getByRole('menuitem', { name: 'Remove from project' }))
  expect(api.projectLink).toHaveBeenLastCalledWith({ kind: 'session', key: 'default/s2' }, null)

  await menu('Loose talk')
  await userEvent.click(screen.getByRole('menuitem', { name: 'New project…' }))
  await userEvent.type(await screen.findByRole('textbox', { name: 'Name' }), 'Fresh{Enter}')
  await waitFor(() => expect(state().sessions['default/s2']).toBe('p_4'))
})

test('a conversation that could not go into its new project says so, also when its row is gone', async () => {
  const { api } = await mount()
  await sidebar().findByRole('button', { name: 'Webshop' })
  fireEvent.contextMenu(await recent('Loose talk'))
  await userEvent.click(screen.getByRole('menuitem', { name: 'New project…' }))
  fireEvent.click(screen.getByRole('button', { name: 'Recent conversations', hidden: true }))
  api.projectLink.mockRejectedValueOnce(new Error(encodeError('projects.moving')))
  await userEvent.type(await screen.findByRole('textbox', { name: 'Name' }), 'Fresh{Enter}')
  await waitFor(() => expect(currentBotToast()).toMatchObject({ tone: 'bad', text: expect.stringMatching(/\w/) }))
  expect(sidebar().queryByRole('button', { name: /Loose talk/ })).toBeNull()
})

const FOLDERS = { folders: [{ id: 'f1', name: 'Clients' }, { id: 'f2', name: 'Home' }], members: { s1: { folder: 'f1', title: 'A', profile: 'default' }, s2: { folder: 'f2', title: 'B', profile: 'neo' } } }

describe('the old folders', () => {
  beforeEach(() => localStorage.setItem(FOLDERS_KEY, JSON.stringify(FOLDERS)))

  test('are handed over once and stay in the storage', async () => {
    const { api, unmount } = await mount({ foldersImported: false })
    await waitFor(() => expect(api.projectsImportFolders).toHaveBeenCalledWith(FOLDERS))
    await waitFor(() => expect(sidebar().queryByText(/folders/)).toBeNull())
    expect(api.projectsImportFolders).toHaveBeenCalledTimes(1)
    unmount()
    const again = await mount()
    await sidebar().findByRole('button', { name: 'Webshop' })
    expect(again.api.projectsImportFolders).not.toHaveBeenCalled()
    expect(JSON.parse(localStorage.getItem(FOLDERS_KEY)!)).toEqual(FOLDERS)
  })

  test('are not silently gone while they are no projects yet, and are asked for again', async () => {
    let answer: (ok: boolean) => void = () => {}
    const imported = vi.fn(() => new Promise<void>((ok, no) => (answer = (x) => (x ? ok() : no(new Error('disk'))))))
    const { push } = await mount({ projects: [], foldersImported: false }, { projectsImportFolders: imported })
    expect(await projects().findByText('Your folders are becoming projects…')).toBeInTheDocument()
    await act(async () => answer(false))
    expect(projects().getByText(/have not become projects yet/)).toBeInTheDocument()
    // A change in between starts no round of its own.
    await push({ projects: [SHOP] })
    expect(imported).toHaveBeenCalledTimes(1)
    await userEvent.click(projects().getByRole('button', { name: 'Try again' }))
    expect(imported).toHaveBeenCalledTimes(2)
    await push({ foldersImported: true })
    expect(projects().queryByText(/folders/)).toBeNull()
  })

  test('are handed over when projects are switched on later', async () => {
    const { api, push } = await mount({ enabled: false, projects: [], foldersImported: false })
    await waitFor(() => expect(api.projects).toHaveBeenCalled())
    await push({ enabled: true })
    await waitFor(() => expect(api.projectsImportFolders).toHaveBeenCalledTimes(1))
  })

  test('never on the phone', async () => {
    vi.stubGlobal('__NISSO_MOBILE__', true)
    try {
      const { api } = await mount({ foldersImported: false })
      await sidebar().findByRole('button', { name: 'Webshop' })
      expect(api.projectsImportFolders).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  test('without folders, or with a broken value, nothing is asked', async () => {
    localStorage.setItem(FOLDERS_KEY, '{"folders":')
    const { api } = await mount({ foldersImported: false })
    await sidebar().findByRole('button', { name: 'Webshop' })
    expect(api.projectsImportFolders).not.toHaveBeenCalled()
  })
})
