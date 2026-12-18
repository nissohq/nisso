import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { SessionListItem } from '../../shared/chat'
import type { CronJob } from '../../shared/cron'
import type { DocEntry } from '../../shared/docs'
import { encodeError } from '../../shared/i18n/errors'
import type { ProjectItems, ProjectsState, TaskRow } from '../../shared/projects'
import { App } from '../App'
import { clearBotToast } from '../bots/actions/toast'
import { mockChatApi } from '../chat/testApi'
import { project, projectsApi } from './testApi'

const now = Math.floor(Date.now() / 1000)
const DIR = '/Users/u/Documents/Nisso/shop'
const row = (id: string, title: string, profile = 'default', ago = 60): SessionListItem => ({ id, title, preview: `About ${title}`, lastActive: now - ago, source: 'desktop', profile })
const doc = (name: string, extra: Partial<DocEntry> = {}): DocEntry => ({ name, path: `${DIR}/${name}`, isDir: false, size: 1, mtime: Date.now(), author: 'neo', ...extra }) as DocEntry
const task = (id: string, title: string, status: string, assignee: string | null = 'neo'): TaskRow => ({ id, title, status, assignee, priority: null, comment_count: 0, created_at: now - 60, started_at: now - 1500, board: 'shop' }) as unknown as TaskRow
const job = (id: string, name: string, profile = 'neo'): CronJob => ({ id, name, profile, profile_name: profile, enabled: true, schedule: { kind: 'cron', expr: '0 3 * * *' }, prompt: 'x' }) as unknown as CronJob
const app = (slug: string, title: string) => ({ slug, title, profile: 'neo', createdAt: now, updatedAt: now, currentVersion: 1, versions: [], url: null, thumbnail: null, installed: false })
const ITEMS: ProjectItems = {
  sessions: [row('s1', 'Gift box page', 'neo'), row('s2', 'Weekly sales', 'default', 30), row('s3', 'Old talk', 'neo', 9000)],
  docs: [doc('Pictures', { isDir: true, sizeLabel: '14 items' }), doc('prices.md', { title: 'Prices', sizeLabel: '6 KB' })],
  tasks: [task('t1', 'Write guide', 'todo', 'mira'), task('t2', 'Fix links', 'running'), task('t3', 'Check the page', 'review')],
  jobs: [job('j1', 'Find broken links'), job('j2', 'Sales report', 'mira')],
  apps: [app('calc', 'Price calculator')],
  failed: []
}
const NONE: ProjectItems = { sessions: [], docs: [], tasks: [], jobs: [], apps: [], failed: [] }
const SHOP = project('p_1', 'Webshop', { folder: 'shop', board: 'shop', description: 'The coffee shop.', counts: { sessions: 3, docs: 2, tasks: 3, jobs: 2, apps: 1 } })
const OFFICE = project('p_2', 'Office')
const OLD = project('p_3', 'Old one', { archived: true })

type Tab = 'overview' | 'sessions' | 'docs' | 'tasks' | 'jobs' | 'apps'
async function open(tab: Tab = 'overview', o: { items?: Partial<ProjectItems>; state?: Partial<ProjectsState>; id?: string; api?: Record<string, unknown> } = {}) {
  const p = projectsApi({ projects: [SHOP, OFFICE, OLD], ...o.state })
  p.api.projectItems.mockImplementation((async (id: string) => (id === 'p_1' ? { ...ITEMS, ...o.items } : NONE)) as never)
  const m = mockChatApi({ title: null })
  Object.assign(m.api, {
    getConn: vi.fn(async () => ({ server: 'up', auth: 'signed-in' })),
    onConn: vi.fn(() => () => {}),
    inbox: vi.fn(async () => []),
    onInbox: vi.fn(() => () => {}),
    onOpenItem: vi.fn(() => () => {}),
    onOpenHome: vi.fn(() => () => {}),
    onBoardChanged: vi.fn(() => () => {}),
    bots: vi.fn(async () => [{ name: 'default', displayName: 'Nisso' }, { name: 'neo', displayName: 'Neo' }, { name: 'mira', displayName: 'Mira' }]),
    cronJobs: vi.fn(async () => []),
    cronRuns: vi.fn(async () => []),
    getAppPrefs: vi.fn(async () => ({ hiddenBots: [] })),
    sessions: vi.fn(async () => []),
    taskDetail: vi.fn(async () => Promise.reject(new Error('x'))),
    assignees: vi.fn(async () => []),
    adminProfiles: vi.fn(async () => [{ name: 'neo', displayName: 'Neo' }]),
    projectTaskCreate: vi.fn(async () => ({ board: 'shop', id: 't_9' })),
    projectFolder: vi.fn(async () => DIR),
    docCreate: vi.fn(async () => `${DIR}/Untitled.md`),
    docMkdir: vi.fn(async () => `${DIR}/New`),
    docsList: vi.fn(async () => ({ entries: [{ ...doc('box.png'), path: `${DIR}/Pictures/box.png` }] })),
    docsPlaces: vi.fn(async () => []),
    docsPrefs: vi.fn(async () => ({ favorites: [] })),
    updateTask: vi.fn(async () => undefined),
    ...p.api,
    ...o.api
  })
  window.history.replaceState(null, '', `/#/project/${o.id ?? 'p_1'}/${tab}`)
  render(<App />)
  await within(await screen.findByRole('main')).findByRole('heading', { level: 1 })
  return { ...p, all: m.api as unknown as Record<string, ReturnType<typeof vi.fn>> }
}
const main = () => within(screen.getByRole('main'))
const panel = () => within(main().getByRole('tabpanel'))
const button = (name: string | RegExp) => main().getByRole('button', { name })
const slow = { timeout: 4000 }

beforeEach(() => {
  act(() => clearBotToast())
  localStorage.clear()
})
const phone = window as unknown as { __NISSO_MOBILE__?: boolean }
afterEach(() => {
  delete phone.__NISSO_MOBILE__
  window.history.replaceState(null, '', '/')
})

test('the tabs tell how much there is, and the arrow keys walk them', async () => {
  await open()
  const tabs = main().getAllByRole('tab')
  expect(tabs.map((x) => x.textContent)).toEqual(['Overview', 'Conversations3', 'Documents2', 'Tasks3', 'Scheduled2', 'Apps1'])
  expect(tabs.map((x) => x.tabIndex)).toEqual([0, -1, -1, -1, -1, -1])
  act(() => tabs[0].focus())
  await userEvent.keyboard('{ArrowRight}')
  expect(main().getByRole('tab', { name: /^Conversations/ })).toHaveFocus()
  expect(main().getByRole('tab', { name: /^Conversations/ })).toHaveAttribute('aria-selected', 'true')
  await userEvent.keyboard('{End}')
  expect(window.location.hash).toBe('#/project/p_1/apps')
  await userEvent.keyboard('{ArrowRight}')
  expect(main().getByRole('tab', { name: 'Overview' })).toHaveFocus()
})

test('the overview shows the newest of everything', async () => {
  await open()
  const chats = within(await panel().findByRole('region', { name: 'Conversations' }))
  expect((await chats.findAllByRole('button', { name: /sales|box page|Old talk/ })).map((x) => x.textContent)).toEqual([expect.stringContaining('Weekly sales'), expect.stringContaining('Gift box page')])
  expect(chats.getByRole('button', { name: 'All 3' })).toBeInTheDocument()
  const tasks = within(panel().getByRole('region', { name: 'Tasks' }))
  expect(tasks.getAllByRole('button').map((x) => x.textContent)).toEqual(['3', 'Check the pageNeeds you', 'Fix linksNeo, started 25 min ago'])
  expect(panel().getByRole('region', { name: 'Documents' })).toHaveTextContent('PricesNeo, now')
  expect(panel().getByRole('region', { name: 'Next runs' })).toHaveTextContent(/Find broken linksNeo, (today|tomorrow)/)
  expect(panel().getByRole('region', { name: 'Description' })).toHaveTextContent('The coffee shop.')
  expect(panel().getByText('Documents / Nisso / shop')).toBeInTheDocument()
})

test('each tab shows the items of the project', async () => {
  await open('sessions')
  expect(await panel().findByRole('button', { name: /Gift box page/ })).toBeInTheDocument()
  await userEvent.click(panel().getByRole('button', { name: 'All bots' }))
  await userEvent.click(panel().getByRole('option', { name: /^default|Nisso/ }))
  expect(panel().queryByRole('button', { name: /Gift box page/ })).toBeNull()
  expect(panel().getByRole('button', { name: /Weekly sales/ })).toBeInTheDocument()
  await userEvent.click(main().getByRole('tab', { name: /^Documents/ }))
  expect(panel().getByText('Prices')).toBeInTheDocument()
  await userEvent.click(main().getByRole('tab', { name: /^Tasks/ }))
  expect(panel().getAllByRole('heading', { level: 3 }).map((h) => h.textContent)).toEqual(['To do1', 'Running1', 'Blocked0', 'In review1'])
  await userEvent.click(main().getByRole('tab', { name: /^Scheduled/ }))
  expect(panel().getByRole('button', { name: /Find broken links/ })).toBeInTheDocument()
  await userEvent.click(main().getByRole('tab', { name: /^Apps/ }))
  expect(panel().getByRole('article', { name: 'Price calculator' })).toBeInTheDocument()
})

test.each([
  ['sessions', 'No conversations yet.'],
  ['docs', 'No documents yet.'],
  ['tasks', 'No tasks yet.'],
  ['jobs', 'No scheduled jobs yet.'],
  ['apps', 'No apps yet.']
] as const)('the empty %s tab says so', async (tab, text) => {
  await open(tab, { items: NONE })
  expect(await panel().findByText(text)).toBeInTheDocument()
  expect(panel().queryByRole('alert')).toBeNull()
})

test('a source that cannot be read is not empty: it says so, can be tried again, and the rest stays', async () => {
  const { api } = await open('sessions', { items: { sessions: [], failed: ['sessions'] } })
  expect(await panel().findByRole('alert')).toHaveTextContent("Conversations can't be loaded right now.")
  expect(panel().queryByText('No conversations yet.')).toBeNull()
  await userEvent.click(main().getByRole('tab', { name: /^Documents/ }))
  expect(panel().getByText('Prices')).toBeInTheDocument()
  expect(panel().queryByRole('alert')).toBeNull()
  await userEvent.click(main().getByRole('tab', { name: /^Conversations/ }))
  api.projectItems.mockImplementation(async () => ITEMS)
  await userEvent.click(panel().getByRole('button', { name: 'Try again' }))
  expect(await panel().findByRole('button', { name: /Gift box page/ })).toBeInTheDocument()
  expect(panel().queryByRole('alert')).toBeNull()
})

test('a short answer does not take away the rows that are shown', async () => {
  const { api, push } = await open('tasks')
  await panel().findByRole('button', { name: /Fix links/ })
  api.projectItems.mockImplementation(async () => ({ ...ITEMS, tasks: [], failed: ['tasks'] }))
  await push({ projects: [{ ...SHOP, updatedAt: 2 }, OFFICE] })
  expect(await panel().findByRole('alert', {}, slow)).toHaveTextContent('Some of it may be missing')
  expect(panel().getByRole('button', { name: /Fix links/ })).toBeInTheDocument()
})

test('when nothing can be read every tab says so', async () => {
  await open('overview', { api: { projectItems: vi.fn(async () => Promise.reject(new Error('down'))) } })
  expect((await panel().findAllByRole('alert')).length).toBeGreaterThan(2)
  expect(panel().queryByText('No tasks yet.')).toBeNull()
})

test('many pushes make few requests, and the page and the sidebar share them', async () => {
  const { api, push } = await open('sessions')
  await panel().findByRole('button', { name: /Gift box page/ })
  expect(api.projectItems).toHaveBeenCalledTimes(1)
  for (let i = 2; i < 12; i++) await push({ projects: [{ ...SHOP, updatedAt: i }, OFFICE] })
  await waitFor(() => expect(api.projectItems.mock.calls.length).toBeGreaterThan(1), slow)
  await act(async () => new Promise((r) => setTimeout(r, 1200)))
  expect(api.projectItems.mock.calls.length).toBeLessThanOrEqual(3)
})

test('a new conversation belongs to the project from its first message', async () => {
  const { all } = await open('sessions')
  await userEvent.click(button('New conversation'))
  const input = await main().findByRole('textbox')
  await userEvent.type(input, 'Hello{Enter}')
  await waitFor(() => expect(all.chatCreate).toHaveBeenCalledWith('default', undefined, undefined, undefined, 'p_1'))
})

test('so does one that is sent from the overview', async () => {
  const { all } = await open()
  const input = await panel().findByRole('textbox', { name: /message|task/i })
  expect(panel().getByRole('button', { name: 'Project: Webshop' })).toBeInTheDocument()
  await userEvent.type(input, 'Hello{Enter}')
  await waitFor(() => expect(all.chatCreate).toHaveBeenCalledWith('default', undefined, undefined, undefined, 'p_1'))
})

test('a new document and a new folder are made in the folder of the project', async () => {
  const { all } = await open('docs')
  await panel().findByText('Prices')
  await userEvent.click(panel().getByRole('button', { name: 'New folder' }))
  await userEvent.type(await panel().findByRole('textbox', { name: 'New folder name' }), '{Enter}')
  await waitFor(() => expect(all.docMkdir).toHaveBeenCalledWith(DIR, 'New folder'))
  await userEvent.click(button('New document'))
  await waitFor(() => expect(all.docCreate).toHaveBeenCalledWith(DIR, 'Untitled document'))
  expect(all.projectFolder).toHaveBeenCalledWith('p_1')
})

test('a folder opens in its place, and the way back is the path', async () => {
  const { all } = await open('docs')
  await userEvent.click(await panel().findByText('Pictures'))
  expect(await panel().findByText('box')).toBeInTheDocument()
  expect(all.docsList).toHaveBeenCalledWith(`${DIR}/Pictures`, false)
  await userEvent.click(panel().getByRole('button', { name: 'shop' }))
  expect(await panel().findByText('Prices')).toBeInTheDocument()
})

test('a new task is made in the project', async () => {
  const { all } = await open('tasks')
  await panel().findByRole('button', { name: /Fix links/ })
  await userEvent.click(button('New task'))
  const dialog = within(await screen.findByRole('dialog', { name: 'New task' }))
  await userEvent.type(dialog.getByRole('textbox', { name: 'Title' }), 'Pay')
  await userEvent.selectOptions(dialog.getByRole('combobox', { name: 'Bot' }), 'mira')
  await userEvent.click(dialog.getByRole('button', { name: 'Create' }))
  await waitFor(() => expect(all.projectTaskCreate).toHaveBeenCalledWith('p_1', { title: 'Pay', assignee: 'mira' }))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
})

test('a task that cannot be made keeps what was written', async () => {
  await open('tasks', { api: { projectTaskCreate: vi.fn(async () => Promise.reject(new Error(encodeError('projects.archived')))) } })
  await userEvent.click(button('New task'))
  const dialog = within(await screen.findByRole('dialog', { name: 'New task' }))
  await userEvent.type(dialog.getByRole('textbox', { name: 'Title' }), 'Pay')
  await userEvent.click(dialog.getByRole('button', { name: 'Create' }))
  expect(await dialog.findByRole('alert')).toBeInTheDocument()
  expect(dialog.getByRole('textbox', { name: 'Title' })).toHaveValue('Pay')
})

test('a new scheduled job is made in the project', async () => {
  const cronCreate = vi.fn(async () => job('j9', 'x'))
  await open('jobs', { api: { cronCreate } })
  await userEvent.click(button('New'))
  const dialog = within(await screen.findByRole('dialog'))
  await userEvent.type(dialog.getAllByRole('textbox').at(-1)!, 'Look at the links')
  fireEvent.submit(dialog.getAllByRole('textbox')[0].closest('form')!)
  await waitFor(() => expect(cronCreate).toHaveBeenCalledWith(expect.objectContaining({ prompt: 'Look at the links' }), expect.any(String), 'p_1'))
})

test('the list of jobs asks for no runs; the jobs of others are not shown', async () => {
  const { all } = await open('jobs')
  await panel().findByRole('button', { name: /Find broken links/ })
  expect(all.cronRuns).not.toHaveBeenCalled()
  // Once, by the sidebar.
  expect(all.cronJobs).toHaveBeenCalledTimes(1)
})

const more = async (item: string) => {
  await userEvent.click(button('More'))
  await userEvent.click(await screen.findByRole('menuitem', { name: item }))
}

test('the question before a deletion says that nothing in the project is deleted', async () => {
  const { api: { projectRemove } } = await open()
  await more('Delete')
  const ask = within(await screen.findByRole('alertdialog'))
  expect(ask.getByText(/Nothing in it is deleted/)).toBeInTheDocument()
  await userEvent.click(ask.getByRole('button', { name: 'Cancel' }))
  expect(projectRemove).not.toHaveBeenCalled()
  await more('Delete')
  await userEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Delete' }))
  expect(projectRemove).toHaveBeenCalledWith('p_1')
  expect(await main().findByRole('heading', { level: 1, name: 'Projects' })).toBeInTheDocument()
})

test('a project that is removed elsewhere leads to the list', async () => {
  const { push } = await open('docs')
  await push({ projects: [OFFICE] })
  expect(await main().findByRole('heading', { level: 1, name: 'Projects' })).toBeInTheDocument()
  expect(window.location.hash).toBe('#/projects')
})

test('an archived project can be read and restored, but nothing is made in it', async () => {
  const { api } = await open('overview', { id: 'p_3' })
  expect(await main().findByText('This project is archived.')).toBeInTheDocument()
  expect(main().queryByRole('button', { name: 'New conversation' })).toBeNull()
  expect(panel().queryByRole('textbox')).toBeNull()
  await userEvent.click(button('Restore'))
  expect(api.projectUpdate).toHaveBeenCalledWith('p_3', { archived: false })
  expect(await main().findByRole('button', { name: 'New conversation' })).toBeInTheDocument()
})

test('with the feature off the page leads home', async () => {
  const p = open('overview', { state: { enabled: false, projects: [] } }).catch(() => undefined)
  await waitFor(() => expect(window.location.hash).toBe(''), slow)
  await p
  expect(screen.queryByRole('tab', { name: 'Overview' })).toBeNull()
})

test('what is not open is not the same as nothing: the overview says so, and shows the folders', async () => {
  await open('overview', { items: { tasks: [task('t1', 'Write guide', 'done')], docs: [doc('Pictures', { isDir: true, sizeLabel: '14 items' })] } })
  const tasks = within(panel().getByRole('region', { name: 'Tasks' }))
  expect(await tasks.findByText('No open tasks.')).toBeInTheDocument()
  expect(tasks.queryByText('No tasks yet.')).toBeNull()
  const docs = within(panel().getByRole('region', { name: 'Documents' }))
  expect(docs.queryByText('No documents yet.')).toBeNull()
  await userEvent.click(docs.getByRole('button', { name: /Pictures/ }))
  expect(window.location.hash).toBe('#/project/p_1/docs')
})

test('an overview with nothing at all says that', async () => {
  await open('overview', { items: NONE })
  expect(await panel().findByText('No tasks yet.')).toBeInTheDocument()
  expect(panel().getByText('No documents yet.')).toBeInTheDocument()
})

test('two quick presses make one document', async () => {
  let done = (_: string): void => {}
  const docCreate = vi.fn(() => new Promise<string>((r) => (done = r)))
  await open('docs', { api: { docCreate } })
  await panel().findByText('Prices')
  await userEvent.dblClick(button('New document'))
  await waitFor(() => expect(docCreate).toHaveBeenCalled())
  await userEvent.click(button('New document'))
  expect(docCreate).toHaveBeenCalledTimes(1)
  await act(async () => done(`${DIR}/Untitled.md`))
})

test('after a document could not be made it can be tried again', async () => {
  const docCreate = vi.fn(async () => Promise.reject(new Error('x')))
  await open('docs', { api: { docCreate } })
  await panel().findByText('Prices')
  await userEvent.click(button('New document'))
  await waitFor(() => expect(docCreate).toHaveBeenCalledTimes(1))
  await userEvent.click(button('New document'))
  await waitFor(() => expect(docCreate).toHaveBeenCalledTimes(2))
})

test('on the phone no document is made, and an app is only shown', async () => {
  phone.__NISSO_MOBILE__ = true
  const appsOpen = vi.fn(async () => undefined)
  const { all } = await open('docs', { api: { appsOpen } })
  await panel().findByText('Prices')
  expect(panel().queryByRole('button', { name: 'New folder' })).toBeNull()
  expect(main().queryByRole('button', { name: 'New document' })).toBeNull()
  expect(button('New conversation')).toBeInTheDocument()
  expect(all.projectFolder).not.toHaveBeenCalled()
  await userEvent.click(main().getByRole('tab', { name: /^Apps/ }))
  const card = await panel().findByRole('article', { name: 'Price calculator' })
  expect(within(card).queryByRole('button')).toBeNull()
  await userEvent.click(card)
  expect(appsOpen).not.toHaveBeenCalled()
})

test('the overview says the bots get the description only when they do', async () => {
  await open('overview', { state: { projectContext: true } })
  expect(await panel().findByText('Bots get this in every conversation started here.')).toBeInTheDocument()
  cleanup()
  await open('overview', { state: { projectContext: false } })
  await panel().findByRole('heading', { name: 'Description' })
  expect(panel().queryByText('Bots get this in every conversation started here.')).toBeNull()
})

describe('with the kanban off', () => {
  const api = { getAppPrefs: vi.fn(async () => ({ hiddenBots: [], kanban: false })) }

  test('a project has no tasks tab or card, and the arrow keys pass over it', async () => {
    await open('docs', { api })
    await waitFor(() => expect(main().getAllByRole('tab').map((x) => x.textContent)).toEqual(['Overview', 'Conversations3', 'Documents2', 'Scheduled2', 'Apps1']))
    act(() => main().getByRole('tab', { name: /^Documents/ }).focus())
    await userEvent.keyboard('{ArrowRight}')
    expect(window.location.hash).toBe('#/project/p_1/jobs')
    await userEvent.click(main().getByRole('tab', { name: 'Overview' }))
    expect(panel().queryByRole('region', { name: 'Tasks' })).toBeNull()
    expect(panel().getByRole('region', { name: 'Documents' })).toBeInTheDocument()
  })

  test('a link to the tasks still opens them', async () => {
    await open('tasks', { api })
    await waitFor(() => expect(main().getByRole('tab', { name: /^Tasks/ })).toHaveAttribute('aria-selected', 'true'))
    expect(panel().getByText('Fix links')).toBeInTheDocument()
  })
})
