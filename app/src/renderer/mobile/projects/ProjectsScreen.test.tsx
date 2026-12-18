import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { encodeError } from '../../../shared/i18n/errors'
import { project } from '../../projects/testApi'
import { parseHash, toHash } from '../routes'
import { at, DIR, ITEMS, OFFICE, phone, SHOP } from './testPhone'

vi.mock('../../chat/ChatView', () => ({
  ChatView: ({ storedId, start }: { storedId: string | null; start?: { project?: string } }) => <p>{storedId ?? `new chat in ${start?.project ?? 'no project'}`}</p>
}))

const back = async (name: string) => fireEvent.click(await screen.findByRole('button', { name }))
const heading = (name: string) => screen.findByRole('heading', { level: 1, name })

test.each(['#/more/projects', '#/more/projects/p_1', ...['sessions', 'docs', 'tasks', 'jobs', 'apps'].map((x) => `#/more/projects/p_1/${x}`), '#/more/projects/p_1/docs/a%20b/c%2Fd'])('%s stays as it is', (h) => {
  expect(toHash(parseHash(h))).toBe(h)
})

describe('Tools', () => {
  test('Projects comes first', async () => {
    await phone('#/more')
    const rows = screen.getAllByRole('button').filter((b) => b.className === 'm-more-row').map((b) => b.textContent)
    expect(rows).toEqual(['Projects', 'Scheduled jobs', 'Tasks', 'Documents', 'Settings'])
  })

  test.each(['#/more', '#/more/projects', '#/more/projects/p_1', '#/more/projects/p_1/docs'])('with the feature off %s is Tools without projects', async (h) => {
    await phone(h, { enabled: false, projects: [] })
    await at('#/more')
    expect(await heading('Tools')).toBeInTheDocument()
    expect(screen.queryByText('Projects')).toBeNull()
  })

  test.each(['#/more', '#/more/projects/p_1'])('an older app on the computer is like the feature off: %s', async (h) => {
    const macOnly = vi.fn(() => Promise.reject(new Error(encodeError('mobile.macOnly'))))
    await phone(h, {}, { projects: macOnly, projectItems: macOnly, onProjects: () => () => {} })
    await at('#/more')
    expect(await heading('Tools')).toBeInTheDocument()
    expect(screen.queryByText('Projects')).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()
  })
})

describe('the list', () => {
  test('a row says what the project needs, and leads to it; back goes section, project, list, Tools', async () => {
    await phone('#/more', { projects: [{ ...SHOP, waiting: 2 }, OFFICE] })
    fireEvent.click(screen.getByRole('button', { name: 'Projects' }))
    expect(await heading('Projects')).toBeInTheDocument()
    expect(await screen.findByRole('button', { name: /Office.*Suggested by Neo/ })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Webshop.*2 tasks/ }))
    await at('#/more/projects/p_1')
    fireEvent.click(await screen.findByRole('button', { name: 'Documents 2' }))
    await at('#/more/projects/p_1/docs')
    await back('Webshop')
    await at('#/more/projects/p_1')
    await back('Projects')
    await at('#/more/projects')
    await back('Tools')
    await at('#/more')
  })

  test('a deep link has the same way back', async () => {
    await phone('#/more/projects/p_1/tasks')
    await back('Webshop')
    await at('#/more/projects/p_1')
    await back('Projects')
    await at('#/more/projects')
  })

  test('archived ones stand under the others', async () => {
    await phone('#/more/projects')
    const old = screen.getByRole('region', { name: 'Archived' })
    expect(within(old).getAllByRole('button').map((b) => b.textContent)).toEqual([expect.stringContaining('Old one')])
  })

  test('without one it says so and offers to make one', async () => {
    await phone('#/more/projects', { projects: [] })
    expect(screen.getByText('You have no projects yet.')).toBeInTheDocument()
    fireEvent.click(screen.getAllByRole('button', { name: 'New project' }).at(-1)!)
    expect(await screen.findByRole('dialog', { name: 'New project' })).toBeInTheDocument()
  })

  test('before the first answer nothing is said to be missing', async () => {
    let answer: (s: unknown) => void = () => {}
    const { state } = await phone('#/more/projects/p_1', {}, { projects: vi.fn(() => new Promise((r) => (answer = r))) })
    expect(screen.getByText('Loading…')).toBeInTheDocument()
    expect(window.location.hash).toBe('#/more/projects/p_1')
    await act(async () => answer(state()))
    expect(await heading('Webshop')).toBeInTheDocument()
  })

  test('offline the last list stays under the banner, and creating says why it fails', async () => {
    const { nisso, link, api } = await phone('#/more/projects')
    const offline = () => Promise.reject(new Error(encodeError('mobile.macOffline')))
    api.projectCreate.mockImplementation(offline)
    nisso.projects.mockImplementation(offline)
    await link('down')
    expect(await screen.findByText("Can't reach the Mac", {}, { timeout: 3000 })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Webshop/ })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'New project' }))
    await userEvent.type(await screen.findByRole('textbox', { name: 'Name' }), 'Shop')
    await userEvent.click(screen.getByRole('button', { name: 'Create' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('The Mac is not reachable')
    expect(screen.getByRole('textbox', { name: 'Name' })).toHaveValue('Shop')
  })
})

describe('a project', () => {
  test('its description, five rows with numbers, and the newest conversations', async () => {
    await phone('#/more/projects/p_1')
    expect(screen.getByText('The coffee shop.')).toBeInTheDocument()
    const rows = within(screen.getByRole('navigation', { name: 'Project sections' })).getAllByRole('button')
    expect(rows.map((r) => r.textContent)).toEqual(['Conversations 3', 'Documents 2', 'Tasks 4', 'Scheduled 1', 'Apps 5'])
    const latest = within(await screen.findByRole('region', { name: 'Latest' })).getAllByRole('button')
    expect(latest.map((r) => r.textContent)).toEqual([expect.stringContaining('Weekly sales'), expect.stringContaining('Gift box page')])
    fireEvent.click(latest[1])
    await at('#/chat/neo/s1')
  })

  test('a conversation started here is in the project', async () => {
    await phone('#/more/projects/p_1')
    fireEvent.click(screen.getByRole('button', { name: 'New conversation in the project' }))
    // The project is in the address, so that a reload keeps it.
    await at('#/chat/default/new/p_1')
    expect(await screen.findByText('new chat in p_1')).toBeInTheDocument()
    await back('Back')
    await at('#/more/projects/p_1')
  })

  test('one that was deleted elsewhere leads to the list', async () => {
    const { push } = await phone('#/more/projects/p_1')
    await push({ projects: [OFFICE] })
    await at('#/more/projects')
  })

  test('an unknown one stays loading while the computer is not reached', async () => {
    const { nisso } = await phone('#/more/projects')
    nisso.projects.mockImplementation(() => Promise.reject(new Error(encodeError('mobile.macOffline'))))
    await act(async () => void (window.location.hash = '#/more/projects/p_new'))
    await act(async () => {})
    expect(screen.getByText('Loading…')).toBeInTheDocument()
    expect(window.location.hash).toBe('#/more/projects/p_new')
  })

  test('an unknown one is asked for again while the link stays up', async () => {
    const { nisso, state } = await phone('#/more/projects')
    nisso.projects.mockRejectedValueOnce(new Error('timeout'))
    vi.useFakeTimers()
    try {
      await act(async () => {
        window.location.hash = '#/more/projects/p_new'
        await vi.advanceTimersByTimeAsync(50)
      })
      expect(screen.getByText('Loading…')).toBeInTheDocument()
      nisso.projects.mockImplementation(async () => state())
      await act(async () => void (await vi.advanceTimersByTimeAsync(4000)))
    } finally {
      vi.useRealTimers()
    }
    await at('#/more/projects')
  })

  test('its menu archives, restores and deletes, and says that nothing in it is deleted', async () => {
    const { api } = await phone('#/more/projects/p_1')
    const more = () => userEvent.click(screen.getByRole('button', { name: 'More' }))
    await more()
    await userEvent.click(screen.getByRole('menuitem', { name: 'Archive' }))
    expect(api.projectUpdate).toHaveBeenLastCalledWith('p_1', { archived: true })
    expect(await screen.findByText('This project is archived.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'New conversation in the project' })).toBeNull()
    await userEvent.click(screen.getByRole('button', { name: 'Restore' }))
    expect(api.projectUpdate).toHaveBeenLastCalledWith('p_1', { archived: false })
    await waitFor(() => expect(screen.queryByText('This project is archived.')).toBeNull())
    await more()
    await userEvent.click(screen.getByRole('menuitem', { name: 'Delete' }))
    expect(screen.getByRole('alertdialog')).toHaveTextContent('Nothing in it is deleted')
    await userEvent.click(screen.getByRole('button', { name: 'Delete' }))
    expect(api.projectRemove).toHaveBeenCalledWith('p_1')
    await at('#/more/projects')
  })
})

describe('the sections', () => {
  test('a folder has an address of its own', async () => {
    const { nisso } = await phone('#/more/projects/p_1/docs')
    expect(screen.queryByRole('button', { name: /New folder|New document/ })).toBeNull()
    fireEvent.click(await screen.findByText('Pictures'))
    await at('#/more/projects/p_1/docs/Pictures')
    expect(await screen.findByText('box')).toBeInTheDocument()
    expect(nisso.docsList).toHaveBeenLastCalledWith(`${DIR}/Pictures`, false)
    expect(await heading('Pictures')).toBeInTheDocument()
    await back('Documents')
    await at('#/more/projects/p_1/docs')
    expect(await screen.findByText('Prices')).toBeInTheDocument()
  })

  test('a folder opened without a connection says so, and is there after the reconnect', async () => {
    const offline = () => Promise.reject(new Error(encodeError('mobile.macOffline')))
    const { nisso, link } = await phone('#/more/projects/p_1/docs/Pictures', {}, { fsPlaces: vi.fn(offline) })
    expect(await screen.findByRole('alert')).toHaveTextContent("Documents can't be loaded right now.")
    expect(screen.queryByText('Loading…')).toBeNull()
    nisso.fsPlaces.mockImplementation(async () => [{ label: 'Nisso', path: '/Users/u/Documents/Nisso' }])
    await link('down')
    await link('up')
    expect(await screen.findByText('box')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  test('the button asks for the folder again', async () => {
    const { nisso } = await phone('#/more/projects/p_1/docs/Pictures', {}, { fsPlaces: vi.fn(() => Promise.reject(new Error('timeout'))) })
    await screen.findByRole('alert')
    nisso.fsPlaces.mockImplementation(async () => [{ label: 'Nisso', path: '/Users/u/Documents/Nisso' }])
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByText('box')).toBeInTheDocument()
  })

  test('a task opens over the list, and a new one is made in the project', async () => {
    const { nisso } = await phone('#/more/projects/p_1/tasks')
    expect(await screen.findByRole('button', { name: /Check the page/ })).toBeInTheDocument()
    expect(screen.queryByRole('group', { name: 'View' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'New task' }))
    await userEvent.type(await screen.findByRole('textbox', { name: 'Title' }), 'Write')
    await userEvent.click(screen.getByRole('button', { name: 'Create' }))
    expect(nisso.projectTaskCreate).toHaveBeenCalledWith('p_1', { title: 'Write' })
  })

  test('a job has its own screen, and back comes to the project', async () => {
    await phone('#/more/projects/p_1/jobs')
    fireEvent.click(await screen.findByRole('button', { name: /Find broken links/, pressed: false }))
    await at('#/more/cron/job/neo/j1')
    await back('Scheduled jobs')
    await at('#/more/projects/p_1/jobs')
  })

  test('an app is no link and says where it opens', async () => {
    await phone('#/more/projects/p_1/apps')
    const item = (await screen.findByText('Price calculator')).closest('li')!
    expect(item).toHaveTextContent('Opens on the computer')
    expect(within(item).queryByRole('button')).toBeNull()
    expect(within(item).queryByRole('link')).toBeNull()
  })

  test('an archived project makes nothing new', async () => {
    await phone('#/more/projects/p_3/tasks')
    expect(await heading('Tasks')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'New task' })).toBeNull()
  })

  test('what could not be read is not said to be empty', async () => {
    await phone('#/more/projects/p_1/apps', {}, { projectItems: vi.fn(async () => ({ ...ITEMS, apps: [], failed: ['apps'] })) })
    expect(await screen.findByRole('alert')).toHaveTextContent("Apps can't be loaded right now.")
    expect(screen.queryByText('No apps yet.')).toBeNull()
  })

  test('an address with an unknown section is the project', async () => {
    await phone('#/more/projects/p_1/nothing', { projects: [project('p_1', 'Webshop')] })
    expect(await heading('Webshop')).toBeInTheDocument()
  })
})

test('with the kanban off neither the tools nor a project offers tasks', async () => {
  localStorage.clear()
  const api = { getAppPrefs: vi.fn(async () => ({ hiddenBots: [], kanban: false })) }
  const { view } = await phone('#/more', {}, api)
  expect(screen.queryByRole('button', { name: 'Tasks' })).toBeNull()
  expect(screen.getByRole('button', { name: 'Scheduled jobs' })).toBeInTheDocument()
  view.unmount()
  await phone('#/more/projects/p_1', {}, api)
  expect(screen.getByRole('button', { name: /^Documents/ })).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: /^Tasks/ })).toBeNull()
  localStorage.clear()
})
