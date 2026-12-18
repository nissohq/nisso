import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { SessionListItem } from '../../shared/chat'
import type { ProjectsState } from '../../shared/projects'
import { mockChatApi } from '../chat/testApi'
import { decls, readCss, rules } from '../test-utils/css-tokens'
import { at, ITEMS, phone } from './projects/testPhone'

// The phone's conversations with projects: the picker of a new one, the header, the long press and the filter.

const now = Math.floor(Date.now() / 1000)
const row = (id: string, title: string, profile: string, ago: number, extra: Partial<SessionListItem> = {}): SessionListItem => ({ id, title, preview: `About ${title}`, lastActive: now - ago, source: 'desktop', profile, ...extra })
const ROWS: Record<string, SessionListItem[]> = {
  default: [row('s2', 'Weekly sales', 'default', 30), row('x1', 'Holiday plans', 'default', 90)],
  neo: [row('s1', 'Gift box page', 'neo', 60), row('x2', 'Logo ideas', 'neo', 120), row('u1', 'Found somewhere', 'neo', 150, { origin: 'unknown' })]
}
const LINKS = { sessions: { 'default/s2': 'p_1', 'neo/s1': 'p_1' } }

async function open(hash: string, state: Partial<ProjectsState> = LINKS, extra: Record<string, unknown> = {}) {
  const chat = mockChatApi()
  const sessionsPage = vi.fn(async ({ profile, q }: { profile: string; q?: string }) => ({ sessions: (ROWS[profile] ?? []).filter((r) => !q || r.title!.includes(q)), state: 'ready' as const }))
  const app = await phone(hash, state, { ...chat.api, sessionsPage, sessions: vi.fn(async () => []), ...extra })
  return { ...app, chat, sessionsPage }
}

const sheet = () => screen.findByRole('dialog', { name: 'Project' })

describe('a new conversation', () => {
  test('picks its project in a sheet, keeps it in the address, and is created with it', async () => {
    const { chat } = await open('#/chat/default/new')
    expect(document.querySelector('.composer .pj-pill')).toBeNull()
    await userEvent.click(await screen.findByRole('button', { name: 'Project: No project' }))
    const list = within(await sheet())
    expect(list.getByRole('radio', { name: 'No project' })).toHaveAttribute('aria-checked', 'true')
    expect(list.queryByRole('radio', { name: 'Old one' })).toBeNull()
    await userEvent.click(list.getByRole('radio', { name: 'Webshop' }))
    await at('#/chat/default/new/p_1')
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Project' })).toBeNull())
    expect(screen.getByRole('button', { name: 'Project: Webshop' })).toBeInTheDocument()
    const input = screen.getByPlaceholderText(/Write to Nisso/)
    fireEvent.change(input, { target: { value: 'hello' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(chat.api.chatCreate).toHaveBeenCalledWith('default', undefined, undefined, undefined, 'p_1'))
  })

  test('opened again from its address, it has the project', async () => {
    await open('#/chat/default/new/p_2')
    expect(await screen.findByRole('button', { name: 'Project: Office' })).toBeInTheDocument()
  })

  test('another bot keeps the project', async () => {
    await open('#/chat/default/new/p_1')
    await userEvent.click(await screen.findByRole('button', { name: 'Who gets the task: Nisso' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Neo' }))
    await at('#/chat/neo/new/p_1')
  })

  test('a new project made from the sheet is picked', async () => {
    await open('#/chat/default/new')
    await userEvent.click(await screen.findByRole('button', { name: 'Project: No project' }))
    await userEvent.click(within(await sheet()).getByRole('button', { name: 'New project…' }))
    await userEvent.type(await screen.findByRole('textbox', { name: 'Name' }), 'Fresh')
    await userEvent.click(screen.getByRole('button', { name: 'Create' }))
    expect(await screen.findByRole('button', { name: 'Project: Fresh' })).toBeInTheDocument()
  })

  test('one started in a project can be taken out of it before it is sent', async () => {
    const { chat } = await open('#/more/projects/p_1')
    await userEvent.click(await screen.findByRole('button', { name: 'New conversation in the project' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Project: Webshop' }))
    await userEvent.click(within(await sheet()).getByRole('radio', { name: 'No project' }))
    await at('#/chat/default/new')
    expect(await screen.findByRole('button', { name: 'Project: No project' })).toBeInTheDocument()
    // Another bot does not bring it back.
    await userEvent.click(screen.getByRole('button', { name: 'Who gets the task: Nisso' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Neo' }))
    await at('#/chat/neo/new')
    expect(await screen.findByRole('button', { name: 'Project: No project' })).toBeInTheDocument()
    const input = screen.getByPlaceholderText(/Write to Neo/)
    fireEvent.change(input, { target: { value: 'hello' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(chat.api.chatCreate).toHaveBeenCalled())
    expect((chat.api.chatCreate.mock.calls[0] as unknown[])[4] ?? null).toBeNull()
  })

  test('while the projects are not known yet, the project of an address shows as loading, not as none', async () => {
    await open('#/chat/default/new/p_2', LINKS, { projects: vi.fn(() => new Promise(() => {})) })
    const pill = await screen.findByRole('button', { name: 'Project: Loading…' })
    expect(pill).toBeDisabled()
    expect(screen.queryByRole('button', { name: 'Project: No project' })).toBeNull()
  })

  test('with the feature off there is no project to pick', async () => {
    await open('#/chat/default/new', { enabled: false })
    await screen.findByPlaceholderText(/Write to Nisso/)
    expect(screen.queryByRole('button', { name: /^Project/ })).toBeNull()
  })
})

describe("the phone's composers: one row", () => {
  const inOrder = (els: (Element | null)[]) => els.every((el, i) => i === 0 || !!(els[i - 1]!.compareDocumentPosition(el!) & Node.DOCUMENT_POSITION_FOLLOWING))

  test('a new conversation: bot, project, plus, then send, all in the bar of the composer, no row above it', async () => {
    await open('#/chat/default/new')
    const project = await screen.findByRole('button', { name: 'Project: No project' })
    const bar = document.querySelector<HTMLElement>('.m-conv .composer-bar')!
    const bot = within(bar).getByRole('button', { name: 'Who gets the task: Nisso' })
    expect(bar).toContainElement(project)
    expect(document.querySelector('.m-conv-pick')).toBeNull()
    expect(document.querySelector('.m-conv .composer')).toHaveClass('has-lead')
    expect(inOrder([bot, project, within(bar).getByRole('button', { name: 'More options' }), bar.querySelector('.composer-send')])).toBe(true)
  })

  test('the project is an icon; a blue dot says that one is picked', async () => {
    await open('#/chat/default/new')
    const none = await screen.findByRole('button', { name: 'Project: No project' })
    expect(none).toHaveClass('m-pick-icon')
    expect(none.textContent).toBe('')
    expect(none.querySelector('.m-pick-dot')).toBeNull()
    await userEvent.click(none)
    await userEvent.click(within(await sheet()).getByRole('radio', { name: 'Webshop' }))
    await at('#/chat/default/new/p_1')
    const picked = await screen.findByRole('button', { name: 'Project: Webshop' })
    expect(picked.querySelector('.m-pick-dot')).not.toBeNull()
  })

  test('the bot is a text button: its picture is 20 px', async () => {
    await open('#/chat/default/new')
    const bot = await screen.findByRole('button', { name: 'Who gets the task: Nisso' })
    expect(bot.querySelector<HTMLElement>('.bot-avatar')!.style.width).toBe('20px')
  })

  test('a stored conversation has no bot or project in its composer', async () => {
    await open('#/chat/neo/s1')
    await screen.findByPlaceholderText(/Write to Neo/)
    expect(document.querySelector('.m-conv .composer')).not.toHaveClass('has-lead')
    expect(document.querySelector('.m-conv .composer-bar .sc-bot, .m-conv .composer-bar .m-pick-icon')).toBeNull()
  })

  test("Home's composer: bot, project icon, plus, send in one bar; the project opens the sheet", async () => {
    await open('#/home')
    const bar = await vi.waitFor(() => document.querySelector<HTMLElement>('.start-composer .composer-bar')!)
    const project = await within(bar).findByRole('button', { name: 'Project: No project' })
    expect(project).toHaveClass('m-pick-icon')
    expect(bar.querySelector('.pj-pill')).toBeNull()
    const bot = bar.querySelector('.sc-bot')
    expect(inOrder([bot, project, within(bar).getByRole('button', { name: 'More options' }), bar.querySelector('.composer-send')])).toBe(true)
    await userEvent.click(project)
    await userEvent.click(within(await sheet()).getByRole('radio', { name: 'Office' }))
    expect((await within(bar).findByRole('button', { name: 'Project: Office' })).querySelector('.m-pick-dot')).not.toBeNull()
  })
})

describe('the header of a conversation', () => {
  test('shows the project, and its menu moves the conversation', async () => {
    const { api } = await open('#/chat/neo/s1')
    // The computer's header is hidden on the phone: the project stands in the phone's own.
    const bar = () => within(document.querySelector<HTMLElement>('.m-conv > .m-bar')!)
    // In the line under the title, after the bot's name; nothing of it on the right of the bar.
    const trigger = await bar().findByRole('button', { name: 'Project: Webshop' })
    expect(trigger.closest('.m-conv-bot')).not.toBeNull()
    expect(document.querySelector('.m-conv > .m-bar > .pj-chip, .m-conv > .m-bar > .pj-in')).toBeNull()
    await userEvent.click(trigger)
    expect(screen.getByRole('menuitem', { name: 'Open the project' })).toBeInTheDocument()
    await userEvent.click(screen.getByRole('menuitem', { name: 'Office' }))
    expect(api.projectLink).toHaveBeenCalledWith({ kind: 'session', key: 'neo/s1' }, 'p_2')
    expect(await bar().findByRole('button', { name: 'Project: Office' })).toBeInTheDocument()
  })

  test('tells what the bot knows of the project only when the bots can know it', async () => {
    const { view } = await open('#/chat/neo/s1')
    expect(await screen.findByText('Neo knows the project’s description, documents and tasks')).toBeInTheDocument()
    view.unmount()
    await open('#/chat/neo/s1', { ...LINKS, projectContext: false })
    await screen.findByPlaceholderText(/Write to Neo/)
    expect(await within(document.querySelector<HTMLElement>('.m-conv > .m-bar')!).findByRole('button', { name: 'Project: Webshop' })).toBeInTheDocument()
    expect(screen.queryByText(/knows the project/)).toBeNull()
  })

  test('nothing of it with the feature off, or on an older computer', async () => {
    await open('#/chat/neo/s1', { ...LINKS, enabled: false })
    await screen.findByPlaceholderText(/Write to Neo/)
    expect(screen.queryByRole('button', { name: /Project|Move to project/ })).toBeNull()
  })
})

describe('all conversations', () => {
  const rowOf = async (title: string) => (await screen.findByText(title)).closest('li')!

  test('a long press offers Move to project and Remove from project', async () => {
    const { api } = await open('#/chat')
    const li = await rowOf('Gift box page')
    fireEvent.pointerDown(li.querySelector('.m-conv-row')!, { pointerType: 'touch', clientX: 10, clientY: 10 })
    await act(() => new Promise((r) => setTimeout(r, 650)))
    const menu = await screen.findByRole('menu')
    expect(within(menu).getByText('Move to project')).toBeInTheDocument()
    await userEvent.click(within(menu).getByRole('menuitem', { name: 'Remove from project' }))
    expect(api.projectLink).toHaveBeenCalledWith({ kind: 'session', key: 'neo/s1' }, null)
    expect(window.location.hash).toBe('#/chat')
  })

  test('the finger lifted after a long press does not open the conversation', async () => {
    await open('#/chat')
    const button = (await rowOf('Gift box page')).querySelector('.m-conv-row')!
    fireEvent.pointerDown(button, { pointerType: 'touch', clientX: 10, clientY: 10 })
    await act(() => new Promise((r) => setTimeout(r, 650)))
    fireEvent.pointerUp(button, { pointerType: 'touch', clientX: 10, clientY: 10 })
    fireEvent.click(button)
    expect(await screen.findByRole('menu')).toBeInTheDocument()
    expect(window.location.hash).toBe('#/chat')
  })

  test('the same menu has a button of its own', async () => {
    const { api } = await open('#/chat')
    const li = await rowOf('Holiday plans')
    await userEvent.click(within(li).getByRole('button', { name: 'Options: Holiday plans' }))
    expect(screen.queryByRole('menuitem', { name: 'Remove from project' })).toBeNull()
    await userEvent.click(screen.getByRole('menuitem', { name: 'Office' }))
    expect(api.projectLink).toHaveBeenCalledWith({ kind: 'session', key: 'default/x1' }, 'p_2')
  })

  test('a moved finger is no long press', async () => {
    await open('#/chat')
    const button = (await rowOf('Gift box page')).querySelector('.m-conv-row')!
    fireEvent.pointerDown(button, { pointerType: 'touch', clientX: 10, clientY: 10 })
    fireEvent.pointerMove(button, { pointerType: 'touch', clientX: 10, clientY: 60 })
    await act(() => new Promise((r) => setTimeout(r, 650)))
    expect(screen.queryByRole('menu')).toBeNull()
  })

  test('the filter narrows to a project, to none, and never counts an unknown one as none', async () => {
    const { nisso } = await open('#/chat')
    await screen.findByText('Logo ideas')
    await userEvent.click(screen.getByRole('button', { name: 'Project: All projects' }))
    const items = screen.getAllByRole('menuitemradio').map((x) => x.textContent)
    expect(items[0]).toBe('All projects')
    expect(items.at(-1)).toBe('No project')
    expect(items).not.toContain('Old one')
    await userEvent.click(screen.getByRole('menuitemradio', { name: 'Webshop' }))
    // The project's own list, which has its older ones too.
    expect(await screen.findByText('Old talk')).toBeInTheDocument()
    expect(screen.queryByText('Logo ideas')).toBeNull()
    expect(nisso.projectItems).toHaveBeenCalledWith('p_1')
    await userEvent.click(screen.getByRole('button', { name: 'Project: Webshop' }))
    await userEvent.click(screen.getByRole('menuitemradio', { name: 'No project' }))
    expect(await screen.findByText('Logo ideas')).toBeInTheDocument()
    expect(screen.getByText('Holiday plans')).toBeInTheDocument()
    expect(screen.queryByText('Gift box page')).toBeNull()
    expect(screen.queryByText('Found somewhere')).toBeNull()
    expect(screen.getByText("It isn't known right now whether 1 item has a project.")).toBeInTheDocument()
  })

  test('a project that goes away leads back to all', async () => {
    const projectItems = vi.fn(async (id: string) => (id === 'p_1' ? ITEMS : { ...ITEMS, sessions: [] }))
    const { push } = await open('#/chat', LINKS, { projectItems })
    await screen.findByText('Logo ideas')
    await userEvent.click(screen.getByRole('button', { name: 'Project: All projects' }))
    await userEvent.click(screen.getByRole('menuitemradio', { name: 'Office' }))
    expect(await screen.findByText('No matching conversations.')).toBeInTheDocument()
    await push({ projects: [] })
    expect(await screen.findByText('Logo ideas')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Project: All projects' })).toBeInTheDocument()
  })

  test('older pages are read until a filtered list has enough to show', async () => {
    const many = Array.from({ length: 50 }, (_, i) => row(`m${i}`, `Linked ${i}`, 'default', 200 + i))
    const older = [row('o1', 'Old loose one', 'default', 9000)]
    const sessionsPage = vi.fn(async ({ profile, offset }: { profile: string; offset: number }) => ({ sessions: profile !== 'default' ? [] : offset ? older : many, state: 'ready' as const }))
    await open('#/chat', { sessions: Object.fromEntries(many.map((r) => [`default/${r.id}`, 'p_1'])) }, { sessionsPage })
    await screen.findByText('Linked 0')
    await userEvent.click(screen.getByRole('button', { name: 'Project: All projects' }))
    sessionsPage.mockClear()
    await userEvent.click(screen.getByRole('menuitemradio', { name: 'No project' }))
    expect(await screen.findByText('Old loose one')).toBeInTheDocument()
    expect(screen.queryByText('No matching conversations.')).toBeNull()
    // Each step reads only the next page, not again from the start.
    expect(sessionsPage.mock.calls.filter(([a]) => a.profile === 'default' && !a.offset)).toHaveLength(0)
    expect(sessionsPage.mock.calls.filter(([a]) => a.profile === 'default' && a.offset === 50)).toHaveLength(1)
  })

  test('a search inside a project says that it may not have seen everything', async () => {
    await open('#/chat')
    await screen.findByText('Logo ideas')
    await userEvent.click(screen.getByRole('button', { name: 'Project: All projects' }))
    await userEvent.click(screen.getByRole('menuitemradio', { name: 'Webshop' }))
    await screen.findByText('Old talk')
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'Gift' } })
    expect(await screen.findByText('Titles and previews were all searched. Matches inside messages may be missing.')).toBeInTheDocument()
    expect(screen.getByText('Gift box page')).toBeInTheDocument()
    expect(screen.queryByText('Old talk')).toBeNull()
  })

  test('with the feature off: no filter, no menu, no long press', async () => {
    await open('#/chat', { enabled: false })
    const li = await rowOf('Gift box page')
    expect(screen.queryByRole('button', { name: /^Project:/ })).toBeNull()
    expect(within(li).queryByRole('button', { name: /^Options/ })).toBeNull()
    fireEvent.contextMenu(li.querySelector('.m-conv-row')!)
    expect(screen.queryByRole('menu')).toBeNull()
    // The rows are as they were before projects.
    expect(li.parentElement).toHaveClass('m-cardlist')
    expect(li).not.toHaveClass('m-conv-li')
  })
})

describe('at 360 px nothing runs out sideways', () => {
  // jsdom lays nothing out: what keeps the new parts inside the screen is checked in the rules themselves.
  const css = rules(readCss('mobile/mobile.css'))
  const of = (selector: string) => decls(css.filter((r) => r.selector.split(',').map((s) => s.trim()).includes(selector)).map((r) => r.body).join(';'))

  test("the composers' controls stay in one row: the bot's name is cut, the project is a full touch target", () => {
    expect(of('.m-shell .start-composer .composer-bar')['flex-wrap']).toBe('nowrap')
    expect(of('.m-shell .composer .sc-bot')).toMatchObject({ 'min-width': '0', flex: '0 1 auto' })
    expect(of('.m-shell .composer .sc-bot-name')).toMatchObject({ 'min-width': '3.2em', 'max-width': '90px', overflow: 'hidden', 'text-overflow': 'ellipsis' })
    // A new conversation's composer wraps (its text has a line of its own): the chip leaves room for the four round buttons.
    expect(of('.m-conv .composer.has-lead .sc-bot')['max-width']).toBe('calc(100% - 174px)')
    expect(of('.m-pick-icon')).toMatchObject({ flex: 'none' })
    expect(of('.m-pick-dot')).toMatchObject({ position: 'absolute', background: 'var(--accent-blue)' })
  })

  test('compact composer: a bot without a pill, smaller buttons, each still a 44 px target', () => {
    expect(of('.m-shell .composer .sc-bot')).toMatchObject({ background: 'transparent', height: '30px', 'font-size': '14px' })
    for (const b of ['.m-shell .composer .composer-more', '.m-shell .composer .m-pick-icon', '.m-shell .composer .mic-btn', '.m-shell .composer .composer-attach'])
      expect(of(b), b).toMatchObject({ width: '36px', height: '36px', 'min-height': '0' })
    expect(of('.m-shell .composer .composer-send')).toMatchObject({ width: '32px', height: '32px', 'min-height': '0' })
    for (const b of ['.sc-bot', '.composer-more', '.m-pick-icon', '.mic-btn', '.composer-attach', '.composer-send'])
      expect(of(`.m-shell .composer ${b}::before`), b).toMatchObject({ position: 'absolute', width: 'max(100%, 44px)', height: 'max(100%, 44px)' })
    for (const b of ['.composer-more', '.m-pick-icon', '.mic-btn', '.composer-attach']) expect(of(`.m-shell .composer ${b} > svg`), b).toMatchObject({ width: '20px', height: '20px' })
  })

  test("the header's project gives way to the title, and is bigger to a finger than it looks", () => {
    expect(of('.m-conv-bot .pj-in')).toMatchObject({ 'min-width': '0', 'min-height': '0', position: 'relative' })
    expect(of('.m-conv-bot .pj-in::after')).toMatchObject({ position: 'absolute', 'min-width': '44px' })
    expect(of('.m-conv-bot .pj-in .pj-in-name')).toMatchObject({ overflow: 'hidden', 'text-overflow': 'ellipsis' })
  })

  test('the menu button of a row is a full touch target and never pushes the row wider', () => {
    expect(of('.m-row-menu')).toMatchObject({ width: '44px', height: '44px', flex: 'none' })
    expect(of('.m-conv-li')).toMatchObject({ display: 'flex', 'min-width': '0' })
  })

  test("a proposal in an item of the inbox takes the whole width through the layout, not a copied avatar width", () => {
    expect(of('.m-detail .th-text:has(> .pj-prop-card)')['padding-left']).toBe('0')
    expect(readCss('mobile/mobile.css')).not.toMatch(/-44px/)
  })
})
