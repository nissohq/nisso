import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { NissoApi } from '../../shared/ipc'
import { encodeError } from '../../shared/i18n/errors'
import type { LeftItem, ProjectsState } from '../../shared/projects'
import { unreadStore } from '../sessions/unread'
import { NavProvider, type Nav } from '../shell/Nav'
import { ProjectDialogHost } from './ProjectDialog'
import { ProjectsPage } from './ProjectsPage'
import { project, projectsApi } from './testApi'

const phone = window as unknown as { __NISSO_MOBILE__?: boolean }
const onPhone = () => void (phone.__NISSO_MOBILE__ = true)
afterEach(() => void delete phone.__NISSO_MOBILE__)

const HOUR = 3_600_000
const SHOP = project('p_1', 'Webshop', { description: 'The coffee shop.', waiting: 2, lastActivity: Date.now() })
const OFFICE = project('p_2', 'Office', { lastActivity: Date.now() - 50 * HOUR })
const TRADE = project('p_3', 'Trade', { createdBy: 'scout' })
const EMPTY = project('p_4', 'Empty')
const OLD = project('p_5', 'Old one', { archived: true })

async function open(init: Partial<ProjectsState> = {}, extra: Record<string, unknown> = {}) {
  const p = projectsApi({ projects: [SHOP, OFFICE, TRADE, EMPTY, OLD], ...init })
  const projectTakeDoc = vi.fn(async () => undefined)
  window.nisso = { ...p.api, projectTakeDoc, bots: vi.fn(async () => [{ name: 'scout', displayName: 'Scout' }]), botAvatar: vi.fn(async () => null), ...extra } as unknown as NissoApi
  const nav = { route: 'projects', navigate: vi.fn(), openSession() {}, openBot() {}, openFile() {}, consumeReveal() {}, openProject: vi.fn() } satisfies Nav
  render(
    <NavProvider value={nav}>
      <ProjectsPage />
      <ProjectDialogHost />
    </NavProvider>
  )
  await waitFor(() => expect(p.api.projects).toHaveBeenCalled())
  return { ...p, nav, projectTakeDoc }
}
const card = async (name: string) => within(await screen.findByRole('article', { name }))

test('active and archived projects are apart', async () => {
  const { nav } = await open()
  await card('Webshop')
  expect(screen.queryByRole('article', { name: 'Old one' })).toBeNull()
  await userEvent.click(screen.getByRole('button', { name: 'Archived' }))
  expect(screen.getAllByRole('article').map((a) => a.getAttribute('aria-label'))).toEqual(['Old one'])
  await userEvent.click(screen.getByRole('button', { name: 'Old one' }))
  expect(nav.openProject).toHaveBeenCalledWith('p_5')
})

test('the foot of a card tells what the project needs, or who suggested it', async () => {
  await open()
  expect((await card('Webshop')).getByText(/^2 tasks are waiting for you, /)).toBeInTheDocument()
  expect((await card('Office')).getByText('Quiet for 2 days')).toBeInTheDocument()
  expect(await (await card('Trade')).findByText('Suggested by Scout')).toBeInTheDocument()
  expect((await card('Empty')).getByText('Nothing here yet')).toBeInTheDocument()
})

test('a new reply is told', async () => {
  await open({ sessions: { 'neo/s_new': 'p_2', 'neo/s_older': 'p_2' } })
  await card('Office')
  act(() => {
    unreadStore().noteProfile('s_new', 'neo')
    unreadStore().noteReply('s_new')
  })
  expect((await card('Office')).getByText(/^1 new reply, /)).toBeInTheDocument()
})

test('a project is archived and restored from its menu', async () => {
  const { api } = await open()
  await userEvent.click((await card('Webshop')).getByRole('button', { name: 'More' }))
  await userEvent.click(await screen.findByRole('menuitem', { name: 'Archive' }))
  expect(api.projectUpdate).toHaveBeenCalledWith('p_1', { archived: true })
  await waitFor(() => expect(screen.queryByRole('article', { name: 'Webshop' })).toBeNull())
  await userEvent.click(screen.getByRole('button', { name: 'Archived' }))
  await userEvent.click((await card('Webshop')).getByRole('button', { name: 'More' }))
  await userEvent.click(await screen.findByRole('menuitem', { name: 'Restore' }))
  expect(api.projectUpdate).toHaveBeenLastCalledWith('p_1', { archived: false })
})

const LEFT: LeftItem[] = [
  { kind: 'session', key: 'neo/s1', title: 'Gift box' },
  { kind: 'session', key: 'neo/s2', title: null },
  { kind: 'job', key: 'neo/j1', title: 'Report' },
  { kind: 'doc', key: 'a/plan.md', title: 'plan.md' }
]

test('what was left without a project can be sorted', async () => {
  const { api, push, projectTakeDoc } = await open({ left: LEFT })
  expect(await screen.findByText('Left without a project: 2 conversations, 1 scheduled job, 1 document')).toBeInTheDocument()
  await userEvent.click(screen.getByRole('button', { name: 'Sort' }))
  const dialog = within(await screen.findByRole('dialog', { name: 'Left without a project' }))
  const item = (name: string) => within(dialog.getByRole('listitem', { name }))
  const pick = async (name: string, into: string) => {
    await userEvent.click(item(name).getByRole('button', { name: /^Project/ }))
    await userEvent.click(await screen.findByRole('menuitemradio', { name: into }))
  }
  await pick('Gift box', 'Webshop')
  expect(api.projectLink).toHaveBeenCalledWith({ kind: 'session', key: 'neo/s1' }, 'p_1')
  await pick('plan.md', 'Office')
  expect(projectTakeDoc).toHaveBeenCalledWith('p_2', 'a/plan.md')
  await userEvent.click(item('Report').getByRole('button', { name: 'Leave it' }))
  expect(api.projectLeaveOut).toHaveBeenCalledWith({ kind: 'job', key: 'neo/j1' })
  await waitFor(() => expect(dialog.queryByRole('listitem', { name: 'Report' })).toBeNull())
  await userEvent.click(item('plan.md').getByRole('button', { name: 'Leave it' }))
  expect(api.projectLeaveOut).toHaveBeenLastCalledWith({ kind: 'doc', key: 'a/plan.md' })
  await waitFor(() => expect(dialog.queryByRole('listitem', { name: 'plan.md' })).toBeNull())
  expect(api.projectLink).toHaveBeenCalledTimes(1)
  await push({ left: [] })
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(screen.queryByText(/^Left without/)).toBeNull()
  // Something that is left out later does not open it by itself.
  await push({ left: LEFT })
  expect(await screen.findByText(/^Left without/)).toBeInTheDocument()
  expect(screen.queryByRole('dialog')).toBeNull()
})

test('on the phone a document can only be left as it is', async () => {
  onPhone()
  await open({ left: LEFT })
  await userEvent.click(await screen.findByRole('button', { name: 'Sort' }))
  const dialog = within(await screen.findByRole('dialog'))
  const buttons = (name: string) => within(dialog.getByRole('listitem', { name })).getAllByRole('button')
  expect(buttons('plan.md').map((b) => b.textContent)).toEqual(['Leave it'])
  expect(buttons('Report')).toHaveLength(2)
})

test('one that cannot be moved says why and stays', async () => {
  await open({ left: LEFT }, { projectTakeDoc: vi.fn(async () => Promise.reject(new Error(encodeError('projects.archived')))) })
  await userEvent.click(await screen.findByRole('button', { name: 'Sort' }))
  const item = within(within(await screen.findByRole('dialog')).getByRole('listitem', { name: 'plan.md' }))
  await userEvent.click(item.getByRole('button', { name: /^Project/ }))
  await userEvent.click(await screen.findByRole('menuitemradio', { name: 'Office' }))
  expect(await item.findByRole('alert')).toBeInTheDocument()
})

test('a waiting proposal makes no project from here', async () => {
  await open({ projects: [], proposals: [{ id: 'pp_1', profile: 'scout', session: null, name: 'Trade', color: '#126fd4', description: '', items: [], docs: [], status: 'waiting', at: 1 }] })
  expect(await screen.findByText('You have no projects yet.')).toBeInTheDocument()
  expect(screen.queryByRole('article')).toBeNull()
})

test('a new project opens when it is made', async () => {
  const { nav } = await open({ projects: [] })
  await userEvent.click((await screen.findAllByRole('button', { name: 'New project' }))[0])
  await userEvent.type(within(await screen.findByRole('dialog')).getByRole('textbox', { name: 'Name' }), 'A')
  await userEvent.click(screen.getByRole('button', { name: 'Create' }))
  await waitFor(() => expect(nav.openProject).toHaveBeenCalledWith('p_1'))
})
