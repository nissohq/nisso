import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { OpenedSession, StoredRow } from '../../shared/chat'
import type { NissoApi } from '../../shared/ipc'
import { ProjectDialogHost } from '../projects/ProjectDialog'
import { project, projectsApi, proposal, settle } from '../projects/testApi'
import { NavProvider } from '../shell/Nav'
import { PaneHostProvider } from '../shell/PaneHost'
import { ChatView, type ChatViewProps } from './ChatView'
import { mockChatApi } from './testApi'

const shop = project('p_1', 'Webshop')
const office = project('p_2', 'Office')
const old = project('p_3', 'Old one', { archived: true })
const PROJECTS = { projects: [shop, office, old] }

function mount(props: Partial<ChatViewProps> = {}, init: Parameters<typeof projectsApi>[0] = PROJECTS, open: Partial<OpenedSession> = {}) {
  const chat = mockChatApi(open)
  const projects = projectsApi(init)
  window.nisso = { ...chat.api, ...projects.api, bots: vi.fn(async () => [{ name: 'neo', displayName: 'Neo' }]) } as unknown as NissoApi
  const openProject = vi.fn()
  const nav = { route: 'home' as const, navigate() {}, openSession() {}, openBot() {}, openFile() {}, consumeReveal() {}, openProject }
  const host = { openItem: vi.fn(), openTask: vi.fn(), open: vi.fn(), close: vi.fn(), selectedKey: null }
  const view = render(
    <NavProvider value={nav}>
      <PaneHostProvider value={host}>
        <ChatView storedId="s1" profile="neo" {...props} />
        <ProjectDialogHost />
      </PaneHostProvider>
    </NavProvider>
  )
  return { chat, ...projects, openProject, view }
}
const chip = (name: string) => screen.findByRole('button', { name })
const pick = async (name: string) => userEvent.click(await screen.findByRole('menuitem', { name }))

describe('the project in the header', () => {
  test('opens the project', async () => {
    const { openProject } = mount({}, { ...PROJECTS, sessions: { 'neo/s1': 'p_1' } })
    await userEvent.click(await chip('Project: Webshop'))
    await pick('Open the project')
    expect(openProject).toHaveBeenCalledWith('p_1')
  })

  test('moves the conversation, also into a new project and out of every one', async () => {
    const { api } = mount()
    await userEvent.click(await chip('Move to project'))
    expect(screen.queryByRole('menuitem', { name: 'Old one' })).toBeNull()
    expect(screen.queryByRole('menuitem', { name: 'Open the project' })).toBeNull()
    await pick('Office')
    expect(api.projectLink).toHaveBeenCalledWith({ kind: 'session', key: 'neo/s1' }, 'p_2')
    await userEvent.click(await chip('Project: Office'))
    await pick('Remove from project')
    expect(api.projectLink).toHaveBeenLastCalledWith({ kind: 'session', key: 'neo/s1' }, null)
    await userEvent.click(await chip('Move to project'))
    await pick('New project…')
    await userEvent.type(await screen.findByRole('textbox', { name: 'Name' }), 'Fresh')
    await userEvent.click(screen.getByRole('button', { name: 'Create' }))
    expect(await chip('Project: Fresh')).toBeInTheDocument()
  })

  test('an archived project shows, and says nothing of what the bot knows', async () => {
    mount({}, { ...PROJECTS, sessions: { 'neo/s1': 'p_3' } }, { title: 'Report' })
    expect(await chip('Project: Old one')).toBeInTheDocument()
    expect(screen.queryByText(/knows the project/)).toBeNull()
  })

  test('the bot\'s knowledge of the project is told above the messages', async () => {
    mount({ displayName: 'Neo' }, { ...PROJECTS, sessions: { 'neo/s1': 'p_1' } })
    expect(await screen.findByText('Neo knows the project’s description, documents and tasks')).toBeInTheDocument()
  })

  test('it is not told when the bots cannot know it, while the rest of the project is there', async () => {
    mount({ displayName: 'Neo' }, { ...PROJECTS, sessions: { 'neo/s1': 'p_1' }, projectContext: false })
    expect(await chip('Project: Webshop')).toBeInTheDocument()
    await screen.findByText('Sum up the report!')
    expect(screen.queryByText(/knows the project/)).toBeNull()
  })

  test('nothing of it while the feature is off, or in a guest\'s conversation', async () => {
    const { view } = mount({}, { enabled: false })
    await screen.findByText('Sum up the report!')
    expect(screen.queryByRole('button', { name: /project/i })).toBeNull()
    view.unmount()
    mount({ profile: 'share-0123456789abcdef' })
    await screen.findByText('Sum up the report!')
    expect(screen.queryByRole('button', { name: /project/i })).toBeNull()
  })
})

describe('the project in the subtitle of the header', () => {
  const meta = () => document.querySelector<HTMLElement>('.view-head-meta')!

  test('stands next to the bot\'s name, as a menu trigger with its mark, name and arrow; nothing on the right', async () => {
    mount({ displayName: 'Neo' }, { ...PROJECTS, sessions: { 'neo/s1': 'p_1' } })
    const trigger = await within(meta()).findByRole('button', { name: 'Project: Webshop' })
    const text = meta().textContent!
    expect(text).toMatch(/^Neo\s*·/)
    expect(text.indexOf('Webshop')).toBeLessThan(text.indexOf('message'))
    expect(trigger.querySelector('.pj-in-name')).toHaveTextContent(/^Webshop$/)
    expect(trigger.querySelector('.pj-mark')).not.toBeNull()
    expect(trigger.querySelector('svg')).not.toBeNull()
    expect(document.querySelector('.view-head-actions .pj-in, .view-head-actions .pj-chip')).toBeNull()
  })

  test('without a project only a folder icon stands there, named for what it does', async () => {
    mount({ displayName: 'Neo' })
    const trigger = await within(meta()).findByRole('button', { name: 'Move to project' })
    expect(trigger).toHaveClass('is-empty')
    expect(trigger.textContent?.replace('·', '').trim()).toBe('')
    expect(trigger.querySelector('.pj-mark')).toBeNull()
    expect(trigger.querySelector('svg')).not.toBeNull()
  })

  test('its menu: open, the projects with a check on the current one, a new one, and out', async () => {
    mount({}, { ...PROJECTS, sessions: { 'neo/s1': 'p_1' } })
    await userEvent.click(await within(meta()).findByRole('button', { name: 'Project: Webshop' }))
    const menu = within(await screen.findByRole('menu'))
    expect(menu.getAllByRole('menuitem').map((i) => i.querySelector('.pj-menu-name')?.textContent)).toEqual(['Open the project', 'Webshop', 'Office', 'New project…', 'Remove from project'])
    expect(menu.getByText('Move to project')).toHaveClass('pj-menu-label')
    expect(menu.getByRole('menuitem', { name: 'Webshop' }).querySelector('.lucide-check')).not.toBeNull()
    expect(menu.getByRole('menuitem', { name: 'Office' }).querySelector('.lucide-check')).toBeNull()
  })

  test('the empty one\'s menu has neither open nor out', async () => {
    mount()
    await userEvent.click(await within(meta()).findByRole('button', { name: 'Move to project' }))
    const menu = within(await screen.findByRole('menu'))
    expect(menu.getAllByRole('menuitem').map((i) => i.querySelector('.pj-menu-name')?.textContent)).toEqual(['Webshop', 'Office', 'New project…'])
  })

  test('a guest\'s bot and the feature off leave the subtitle as it was', async () => {
    const { view } = mount({ profile: 'share-0123456789abcdef' }, { ...PROJECTS, sessions: { 'share-0123456789abcdef/s1': 'p_1' } })
    await screen.findByText('Sum up the report!')
    expect(meta().querySelector('button')).toBeNull()
    view.unmount()
    mount({}, { enabled: false })
    await screen.findByText('Sum up the report!')
    expect(meta().querySelector('button')).toBeNull()
  })
})

describe('a new conversation', () => {
  const send = async (text: string) => userEvent.type(screen.getByRole('textbox'), `${text}{Enter}`)

  test('is stored with the project that was picked in its composer', async () => {
    const { chat } = mount({ storedId: null })
    await userEvent.click(await chip('Project: No project'))
    expect(screen.queryByRole('menuitemradio', { name: 'Old one' })).toBeNull()
    await userEvent.click(await screen.findByRole('menuitemradio', { name: 'Office' }))
    await send('Hello')
    await waitFor(() => expect(chat.api.chatCreate).toHaveBeenCalledWith('neo', undefined, undefined, undefined, 'p_2'))
  })

  test('starts on the project it was opened with, which can be taken away', async () => {
    const { chat } = mount({ storedId: null, start: { project: 'p_1' } })
    await userEvent.click(await chip('Project: Webshop'))
    await userEvent.click(await screen.findByRole('menuitemradio', { name: 'No project' }))
    await send('Hello')
    await waitFor(() => expect(chat.api.chatCreate).toHaveBeenCalled())
    expect((chat.api.chatCreate.mock.calls as unknown[][])[0].filter(Boolean)).toEqual(['neo'])
  })

  test('has no picker while the feature is off, nor has a stored one', async () => {
    const { view } = mount({ storedId: null }, { enabled: false })
    await act(async () => {})
    expect(screen.queryByRole('button', { name: /^Project:/ })).toBeNull()
    view.unmount()
    mount()
    await screen.findByText('Sum up the report!')
    expect(document.querySelector('.composer .pj-pill')).toBeNull()
  })
})

describe('a project that the bot proposed', () => {
  const tool = 'mcp__nisso__propose_project'
  const rowsOf = (id: string, args: object = {}): StoredRow[] => [
    { id: 1, role: 'user', content: 'Make a project', tool_calls: null, tool_name: null, tool_call_id: null, timestamp: 1_700_000_000 },
    { id: 2, role: 'assistant', content: null, tool_name: null, tool_call_id: null, timestamp: 1_700_000_010, tool_calls: [{ id: 'c1', type: 'function', function: { name: tool, arguments: JSON.stringify(args) } }] },
    { id: 3, role: 'tool', content: JSON.stringify({ result: JSON.stringify({ proposal_id: id, status: 'waiting_for_owner' }) }), tool_calls: null, tool_name: tool, tool_call_id: 'c1', timestamp: 1_700_000_011 },
    { id: 4, role: 'assistant', content: 'I prepared it.', tool_calls: null, tool_name: null, tool_call_id: null, timestamp: 1_700_000_020 }
  ]
  const waiting = proposal('pp_1', 'Wholesale partners', { profile: 'neo', description: 'Shops.' })

  test('shows its card under the answer, with what the app knows of it and not what the bot says', async () => {
    const { api } = mount({}, { ...PROJECTS, proposals: [waiting] }, { rows: rowsOf('pp_1', { name: 'Another name' }) })
    const card = within(await screen.findByRole('group', { name: 'Wholesale partners' }))
    expect(screen.queryByText('Another name')).toBeNull()
    // Enter in the composer presses nothing of it.
    await userEvent.type(screen.getByRole('textbox'), '{Enter}')
    expect(api.projectDecide).not.toHaveBeenCalled()
    settle()
    await userEvent.click(card.getByRole('button', { name: 'Create' }))
    expect(api.projectDecide).toHaveBeenCalledWith('pp_1', { create: true })
  })

  test.each([
    ['an unknown id', { proposals: [waiting] }, 'pp_2', 'neo'],
    ['the feature off', { enabled: false, proposals: [waiting] }, 'pp_1', 'neo'],
    ['another bot\'s proposal', { proposals: [{ ...waiting, profile: 'scout' }] }, 'pp_1', 'neo'],
    ['a guest\'s conversation', { proposals: [{ ...waiting, profile: 'share-0123456789abcdef' }] }, 'pp_1', 'share-0123456789abcdef']
  ])('%s: the result is plain text with no buttons', async (_what, init, id, profile) => {
    mount({ profile }, init, { rows: rowsOf(id) })
    await screen.findByText('I prepared it.')
    await act(async () => {})
    expect(screen.queryByRole('button', { name: /Create|Edit|Reject/ })).toBeNull()
    await userEvent.click(screen.getByRole('button', { name: /1 step/ }))
    await userEvent.click(screen.getByRole('button', { name: /propose_project/ }))
    expect(screen.getByText(new RegExp(id))).toBeInTheDocument()
  })

  test('many cards and messages share one request', async () => {
    const rows = [...rowsOf('pp_1'), ...rowsOf('pp_1').map((r) => ({ ...r, id: r.id + 10, tool_call_id: r.tool_call_id && 'c2', tool_calls: r.tool_calls && [{ ...(r.tool_calls as { id: string }[])[0], id: 'c2' }] }))] as StoredRow[]
    const { api } = mount({}, { ...PROJECTS, proposals: [waiting] }, { rows })
    expect(await screen.findAllByRole('group', { name: 'Wholesale partners' })).toHaveLength(2)
    expect(api.projects).toHaveBeenCalledTimes(1)
  })
})
