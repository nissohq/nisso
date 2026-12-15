import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactNode } from 'react'
import type { SessionListItem, SessionsQuery } from '../../shared/chat'
import type { CronJob } from '../../shared/cron'
import type { DocEntry } from '../../shared/docs'
import { DOCS_PLACE_LABEL } from '../../shared/docs'
import type { NissoApi } from '../../shared/ipc'
import type { ProjectsState } from '../../shared/projects'
import { PublishedAppsPage } from '../apps/PublishedAppsPage'
import { clearArtifactsCache } from '../artifacts/useArtifacts'
import { clearRunsCache } from '../cron/runsData'
import { Cron } from '../pages/Cron'
import { Files } from '../pages/Files'
import { SessionsPage } from '../pages/SidebarPages'
import { Tasks } from '../pages/Tasks'
import { createPaneStore, PaneStoreProvider } from '../pane/store'
import { CommandPalette } from '../search/CommandPalette'
import { GeneralSection } from '../settings/GeneralSection'
import { NavProvider, type Nav } from '../shell/Nav'
import { PaneHostProvider } from '../shell/PaneHost'
import { ProjectFilter } from './ProjectFilter'
import { pickProject, project, projectsApi } from './testApi'

const NOW = Math.floor(Date.now() / 1000)
const R = '/h/Documents/Nisso'
const SHOP = project('p_1', 'Webshop', { folder: 'shop', board: 'shop' })
const OFFICE = project('p_2', 'Office', { folder: 'work/office' })
const OLD = project('p_3', 'Old one', { folder: 'old', archived: true })
const STATE: Partial<ProjectsState> = {
  projects: [SHOP, OFFICE, OLD],
  sessions: { 'neo/s1': 'p_1', 'default/d2': 'p_3' },
  tasks: { 'main/m2': 'p_1', 'shop/t2': null },
  jobs: { 'neo/j1': 'p_1', 'mira/j3': 'p_3' },
  apps: { form: 'p_1' }
}
const row = (id: string, title: string, profile = 'neo', ago = 60): SessionListItem => ({ id, title, preview: `About ${title}`, lastActive: NOW - ago, source: 'desktop', profile })
const card = (id: string, title: string, status = 'todo', assignee: string | null = 'neo') => ({ id, title, status, assignee, comment_count: 0, latest_summary: null })
const job = (id: string, name: string, profile = 'neo') =>
  ({ id, name, prompt: 'p', schedule: { kind: 'cron', expr: '0 9 * * *', display: '0 9 * * *' }, schedule_display: '0 9 * * *', enabled: true, state: 'scheduled', next_run_at: null, last_run_at: null, last_error: null, latest_execution: null, profile, profile_name: profile, is_default_profile: false }) as unknown as CronJob
const app = (slug: string, title: string) => ({ slug, title, profile: 'neo', createdAt: NOW, updatedAt: NOW, currentVersion: 1, versions: [], url: null, thumbnail: null, installed: false })
const entry = (dir: string, name: string, isDir = false): DocEntry => ({ name, path: `${dir}/${name}`, isDir, hidden: false }) as DocEntry
const bot = (name: string, displayName: string) => ({ name, displayName, isDefault: name === 'default', model: null, provider: null, skillCount: 0, description: null })
const BOTS = [bot('default', 'Nisso'), bot('mira', 'Mira'), bot('neo', 'Neo')]
const SESSIONS: Record<string, SessionListItem[]> = { neo: [row('s1', 'Gift page'), row('s2', 'Loose talk', 'neo', 90)], default: [row('d1', 'Sales', 'default', 30), row('d2', 'Old talk', 'default', 120)] }

function setup(ui: ReactNode, o: { state?: Partial<ProjectsState>; api?: Record<string, unknown>; noProjects?: boolean } = {}) {
  const p = projectsApi({ ...STATE, ...o.state })
  const api = {
    bots: vi.fn(async () => BOTS),
    botProfiles: vi.fn(async () => BOTS),
    adminProfiles: vi.fn(async () => BOTS),
    onConn: () => () => {},
    sessions: vi.fn(async ({ profile = 'default', offset = 0, q }: SessionsQuery) => (SESSIONS[profile] ?? []).filter((s) => !q || s.title!.toLowerCase().includes(q)).slice(offset, offset + 50)),
    onChatEvent: () => () => {},
    sessionUpdate: vi.fn(async () => {}),
    sessionDelete: vi.fn(async () => {}),
    board: vi.fn(async (slug: string) => ({ columns: [{ name: 'todo', tasks: slug === 'shop' ? [card('t1', 'Fix links'), card('t2', 'Taken out')] : [card('m1', 'Buy milk'), card('m2', 'Linked one', 'todo', 'mira')] }] })),
    onBoardChanged: () => () => {},
    cronJobs: vi.fn(async () => [job('j1', 'Broken links'), job('j2', 'Backup'), job('j3', 'Old report', 'mira')]),
    cronRuns: vi.fn(async (id: string) => [{ id: `r_${id}`, job_id: id, status: 'ok', started_at: NOW - 100, ended_at: NOW - 50, session_id: null }]),
    cronDeliveryTargets: vi.fn(async () => []),
    cronCreate: vi.fn(async () => ({ id: 'new1' })),
    cronUpdate: vi.fn(async () => ({})),
    appsList: vi.fn(async () => [app('form', 'Order form'), app('menu', 'Menu')]),
    onAppsChanged: () => () => {},
    adminRecentArtifactsSource: vi.fn(async () => []),
    docsPlaces: vi.fn(async () => [{ label: DOCS_PLACE_LABEL, path: R }, { label: 'DEV', path: '/h/DEV' }]),
    docsList: vi.fn(async (path: string) => ({ entries: path === R ? [entry(R, 'shop', true), entry(R, 'other', true), entry(R, 'a.md')] : path === `${R}/work` ? [entry(`${R}/work`, 'office', true)] : [] })),
    docsPrefs: vi.fn(async () => ({ favorites: [] })),
    fsList: vi.fn(async (path: string) => ({ entries: path === R ? [entry(R, 'shop', true), entry(R, 'other', true)] : [] })),
    projectFolder: vi.fn(async (): Promise<string | null> => `${R}/work/office`),
    searchFiles: vi.fn(async () => [{ path: `${R}/shop/links.md`, name: 'links.md' }, { path: `${R}/links.txt`, name: 'links.txt' }]),
    getAppPrefs: vi.fn(async () => ({ hiddenBots: [], documentRoots: [], languageResolved: 'en', language: 'en', ownerName: 'A', briefTime: '' })),
    onInbox: () => () => {},
    ...(o.noProjects ? {} : p.api),
    boards: vi.fn(async () => [{ slug: 'main', name: 'Main', total: 2 }, { slug: 'shop', name: 'Shop board', total: 2 }]),
    fsPlaces: vi.fn(async () => [{ label: 'Nisso', path: R }]),
    ...o.api
  }
  window.nisso = api as unknown as NissoApi
  const nav = { route: 'sessions', navigate: vi.fn(), openSession: vi.fn(), openBot: vi.fn(), openFile: vi.fn(), consumeReveal: vi.fn(), openProject: vi.fn() } satisfies Nav
  const host = { open: vi.fn(), close: vi.fn(), openItem: vi.fn(), openTask: vi.fn(), selectedKey: null }
  const view = render(
    <PaneStoreProvider value={createPaneStore(null)}>
      <PaneHostProvider value={host}>
        <NavProvider value={nav}>{ui}</NavProvider>
      </PaneHostProvider>
    </PaneStoreProvider>
  )
  return { ...view, api, nav, host, push: p.push, state: p.state }
}
const texts = (selector: string) => [...document.querySelectorAll(selector)].map((x) => x.textContent)
const tagOf = (text: string, within: string) => [...document.querySelectorAll(within)].find((x) => x.textContent!.includes(text))?.querySelector('.pj-tag')?.textContent ?? null

beforeEach(() => {
  localStorage.clear()
  clearRunsCache()
  clearArtifactsCache()
})

describe('with the feature off every screen is as it was', () => {
  const screens: [string, ReactNode, string][] = [
    ['conversations', <SessionsPage key="s" />, 'Gift page'],
    ['tasks', <Tasks key="t" />, 'Fix links'],
    ['tasks on the phone', <Tasks key="tm" compact />, 'Fix links'],
    ['scheduled jobs', <Cron key="c" />, 'Broken links'],
    ['apps', <PublishedAppsPage key="a" />, 'Order form'],
    ['documents', <Files key="d" />, 'other'],
    ['settings', <GeneralSection key="g" />, 'Language']
  ]
  test.each(screens)('%s', async (name, ui, text) => {
    const shown = async (o: Parameters<typeof setup>[1]) => {
      const v = setup(ui, o)
      await screen.findAllByText(text)
      await act(async () => void (await new Promise((r) => setTimeout(r, 30))))
      const html = v.container.innerHTML.replace(/radix-[^"]*|_r_\w+_/g, '')
      v.unmount()
      clearRunsCache()
      return html
    }
    const off = await shown({ state: { enabled: false, projects: [], sessions: {}, tasks: undefined, jobs: undefined, apps: undefined } })
    const before = await shown({ noProjects: true })
    if (name === 'settings') return expect(off).toContain('Use projects')
    expect(off).toBe(before)
    expect(off).not.toContain('pj-')
  })
})

describe('conversations', () => {
  const titles = () => texts('.pj-row-name')
  test('all of them with their project, newest first; the filter narrows and comes back', async () => {
    const { push } = setup(<SessionsPage />)
    await screen.findByText('Gift page')
    expect(titles()).toEqual(['Sales', 'Gift page', 'Loose talk', 'Old talk'])
    expect(titles().map((x) => tagOf(x!, '.pj-row'))).toEqual(['No project', 'Webshop', 'No project', 'Old one'])
    await pickProject('All projects', 'No project')
    expect(titles()).toEqual(['Sales', 'Loose talk'])
    await pickProject('No project', 'Office')
    expect(await screen.findByText('No matching conversations.')).toBeInTheDocument()
    await push({ projects: [SHOP, { ...OFFICE, archived: true }, OLD] })
    expect(titles()).toHaveLength(4)
    expect(screen.getByRole('button', { name: 'Project: All projects' })).toBeInTheDocument()
  })

  test('a project shows all of its conversations with one request, also those on no page, and tells what is missing', async () => {
    const { api } = setup(<SessionsPage />)
    api.projectItems!.mockResolvedValue({ sessions: [row('s1', 'Gift page'), row('s0', 'Long ago', 'neo', 9e6)], docs: [], tasks: [], jobs: [], apps: [], failed: ['sessions'] })
    await screen.findByText('Gift page')
    const before = api.sessions.mock.calls.length
    await pickProject('All projects', 'Webshop')
    await waitFor(() => expect(titles()).toEqual(['Gift page', 'Long ago']))
    expect(screen.getByRole('alert')).toHaveTextContent('Some of it may be missing')
    expect(api.projectItems!.mock.calls).toEqual([['p_1']])
    expect(api.sessions.mock.calls.length).toBe(before)
  })

  const many = Array.from({ length: 70 }, (_, i) => row(`x${i}`, `Talk ${i}`, 'neo', 60 + i))
  test('what has no project is looked for on later pages too', async () => {
    const all = [...many, row('last', 'Without one', 'neo', 5000)]
    setup(<SessionsPage />, { state: { sessions: Object.fromEntries(many.map((r) => [`neo/${r.id}`, 'p_1'])) }, api: { sessions: vi.fn(async ({ profile, offset = 0 }: SessionsQuery) => (profile === 'neo' ? all.slice(offset, offset + 50) : [])) } })
    await screen.findByText('Talk 0')
    expect(screen.queryByText('Without one')).toBeNull()
    await pickProject('All projects', 'No project')
    expect(await screen.findByText('Without one')).toBeInTheDocument()
    expect(titles()).toEqual(['Without one'])
  })

  test('all of them can be paged', async () => {
    setup(<SessionsPage />, { api: { sessions: vi.fn(async ({ profile, offset = 0 }: SessionsQuery) => (profile === 'neo' ? many.slice(offset, offset + 50) : [])) } })
    await screen.findByText('Talk 0')
    expect(titles()).toHaveLength(50)
    await userEvent.click(screen.getByRole('button', { name: 'Load more' }))
    await waitFor(() => expect(titles()).toHaveLength(70))
    expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull()
  })

  test('one whose project is not known is not said to have none', async () => {
    const { push, api } = setup(<SessionsPage />, { state: { failed: ['sessions'] }, api: { sessions: vi.fn(async ({ profile }: SessionsQuery) => (profile === 'neo' ? [row('s1', 'Gift page'), { ...row('b', 'A branch'), origin: 'unknown' }] : [])) } })
    await screen.findByText('A branch')
    expect(tagOf('A branch', '.pj-row')).toBeNull()
    await pickProject('All projects', 'No project')
    expect(titles()).toEqual([])
    expect(screen.getByRole('alert')).toHaveTextContent("It isn't known right now whether 1 item has a project.")
    expect(screen.queryByText('No matching conversations.')).toBeNull()
    const before = api.projects!.mock.calls.length
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(api.projects!.mock.calls.length).toBe(before + 1)
    await push({ failed: undefined })
    expect(titles()).toEqual([])
    // The server has found it out by now.
    api.sessions.mockImplementation(async ({ profile }: SessionsQuery) => (profile === 'neo' ? [row('s1', 'Gift page'), { ...row('b', 'A branch'), origin: null }] : []))
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(titles()).toEqual(['A branch']))
    expect(screen.queryByRole('alert')).toBeNull()
  })

  test.each(['starting', 'busy'] as const)('a bot that is %s is asked again by the timer only, and the others go on', async (state) => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      let isReady = false
      const page = vi.fn(async ({ profile, offset = 0 }: SessionsQuery) =>
        profile === 'default' && !isReady ? { sessions: [], state } : { sessions: profile === 'neo' ? many.slice(offset, offset + 50) : profile === 'default' ? [row('d1', 'Sales', 'default', 30)] : [], state: 'ready' })
      const asked = (p: string) => page.mock.calls.filter(([q]) => q.profile === p).length
      setup(<SessionsPage />, { api: { sessionsPage: page } })
      await screen.findByText('Talk 0')
      await pickProject('All projects', 'No project')
      await act(async () => void (await vi.advanceTimersByTimeAsync(1_000)))
      expect(asked('default')).toBe(1)
      await userEvent.click(screen.getByRole('button', { name: 'Load more' }))
      await waitFor(() => expect(titles()).toHaveLength(70))
      expect(asked('default')).toBe(1)
      isReady = true
      await act(async () => void (await vi.advanceTimersByTimeAsync(5_100)))
      expect(titles()).toContain('Sales')
      expect(asked('default')).toBe(2)
      expect(asked('neo')).toBe(2)
    } finally {
      vi.useRealTimers()
    }
  })

  test('a bot that gets busy during a reload keeps its rows, and is read from the start once it answers', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      let now: { sessions: SessionListItem[]; state: string } = { sessions: [row('a', 'Before')], state: 'ready' }
      let isBroken = true
      const page = vi.fn(async ({ profile }: SessionsQuery) => {
        if (profile === 'mira' && isBroken) throw new Error('down')
        return profile === 'neo' ? now : { sessions: [], state: 'ready' }
      })
      setup(<SessionsPage />, { api: { sessionsPage: page } })
      await screen.findByText('Before')
      now = { sessions: [], state: 'busy' }
      isBroken = false
      await userEvent.click(screen.getByRole('button', { name: 'Try again' }))
      await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
      expect(titles()).toEqual(['Before'])
      await act(async () => void (await vi.advanceTimersByTimeAsync(5_100)))
      expect(titles()).toEqual(['Before'])
      now = { sessions: [row('b', 'After')], state: 'ready' }
      await act(async () => void (await vi.advanceTimersByTimeAsync(5_100)))
      expect(titles()).toEqual(['After'])
    } finally {
      vi.useRealTimers()
    }
  })

  test('a bot that cannot be read does not stop the others', async () => {
    const all = [...many, row('last', 'Without one', 'neo', 5000)]
    const sessions = vi.fn(async ({ profile, offset = 0 }: SessionsQuery) => {
      if (profile === 'mira') throw new Error('broken')
      return profile === 'neo' ? all.slice(offset, offset + 50) : []
    })
    setup(<SessionsPage />, { state: { sessions: Object.fromEntries(many.map((r) => [`neo/${r.id}`, 'p_1'])) }, api: { sessions } })
    await screen.findByText('Talk 0')
    await pickProject('All projects', 'No project')
    expect(await screen.findByText('Without one')).toBeInTheDocument()
    expect(screen.getByRole('alert')).toBeInTheDocument()
    expect(sessions.mock.calls.filter(([q]) => q.profile === 'mira')).toHaveLength(1)
  })

  describe('of one bot', () => {
    const own = [row('o1', 'Old gift ideas', 'neo', 9e6), row('o2', 'Prices', 'neo', 9.1e6), row('o3', 'Gift of another bot', 'mira')]
    const links = { 'neo/o1': 'p_1', 'neo/o2': 'p_1', 'mira/o3': 'p_1' }
    const open = async (o: Parameters<typeof setup>[1] = {}) => {
      const v = setup(<SessionsPage />, { ...o, state: { sessions: links, ...o.state } })
      v.api.projectItems!.mockResolvedValue({ sessions: own, docs: [], tasks: [], jobs: [], apps: [], failed: [] })
      await userEvent.click(await screen.findByRole('button', { name: 'All bots' }))
      await userEvent.click(screen.getByRole('option', { name: /Neo/ }))
      await waitFor(() => expect(texts('.sess-title').length).toBeGreaterThan(0))
      return v
    }
    const full = (n = 50) => vi.fn(async ({ profile, offset = 0, q }: SessionsQuery) => (profile !== 'neo' ? [] : q ? many.slice(0, n) : Array.from({ length: 3000 }, (_, i) => row(`y${i}`, `Other ${i}`)).slice(offset, offset + 50)))

    test("a project's list is read at once, not looked for page by page", async () => {
      const { api } = await open({ api: { sessions: full() } })
      const before = api.sessions.mock.calls.length
      await pickProject('All projects', 'Webshop')
      await waitFor(() => expect(texts('.sess-title')).toEqual(['Old gift ideas', 'Prices']))
      expect(api.sessions.mock.calls.length).toBe(before)
      expect(api.projectItems!.mock.calls).toEqual([['p_1']])
    })

    test('a search finds what the engine cut off, and says that some may be missing', async () => {
      await open({ api: { sessions: full() } })
      await pickProject('All projects', 'Webshop')
      await userEvent.type(screen.getByRole('searchbox'), 'ideas GIFT')
      await waitFor(() => expect(texts('.sess-title')).toEqual(['Old gift ideas']))
      expect(await screen.findByText(/Matches inside messages may be missing/)).toBeInTheDocument()
      await userEvent.clear(screen.getByRole('searchbox'))
      await userEvent.type(screen.getByRole('searchbox'), 'nowhere')
      await waitFor(() => expect(texts('.sess-title')).toEqual([]))
      expect(await screen.findByText(/Matches inside messages may be missing/)).toBeInTheDocument()
      expect(screen.queryByText('No matching conversations.')).toBeNull()
    })

    test.each([['Webshop', /Matches inside messages may be missing/], ['No project', /Not every match could be checked/]])('a short answer may be cut as well: %s', async (to, note) => {
      // The engine merges many found messages into few conversations.
      await open({ state: { sessions: { ...links, 'neo/x0': 'p_2' } }, api: { sessions: full(1) } })
      await pickProject('All projects', to)
      expect(screen.queryByText(note)).toBeNull()
      await userEvent.type(screen.getByRole('searchbox'), 'nowhere')
      // Not a word of it before the answer is there.
      expect(await screen.findByText(note)).toBeInTheDocument()
      expect(texts('.sess-title')).toEqual([])
      expect(screen.queryByText('No matching conversations.')).toBeNull()
    })

    test('"Try again" for what is not known reads every loaded page again', async () => {
      let isKnown = false
      const all = [...many, row('late', 'Late one', 'neo', 5000)]
      const sessions = vi.fn(async ({ profile, offset = 0 }: SessionsQuery) =>
        profile !== 'neo' ? [] : all.map((r) => (r.id === 'late' ? { ...r, origin: isKnown ? null : ('unknown' as const) } : r)).slice(offset, offset + 50))
      await open({ state: { sessions: Object.fromEntries(many.map((r) => [`neo/${r.id}`, 'p_1'])) }, api: { sessions } })
      await pickProject('All projects', 'No project')
      const again = within(await screen.findByRole('alert')).getByRole('button', { name: 'Try again' })
      isKnown = true
      await userEvent.click(again)
      await waitFor(() => expect(texts('.sess-title')).toEqual(['Late one']))
      expect(screen.queryByRole('alert')).toBeNull()
    })

    test('it also finds by what was said, and an answer that is whole may say that there is none', async () => {
      const sessions = vi.fn(async ({ profile, q }: SessionsQuery) => (profile !== 'neo' ? [] : q === 'espresso' ? [{ ...own[1], preview: '…espresso…' }, row('x', 'Other espresso')] : q ? [] : [row('y', 'Other')]))
      await open({ api: { sessions } })
      await pickProject('All projects', 'Webshop')
      await userEvent.type(screen.getByRole('searchbox'), 'espresso')
      await waitFor(() => expect(texts('.sess-title')).toEqual(['Prices']))
      await userEvent.clear(screen.getByRole('searchbox'))
      await userEvent.type(screen.getByRole('searchbox'), 'nowhere')
      expect(await screen.findByText('No matching conversations.')).toBeInTheDocument()
      expect(screen.queryByText(/Not every match/)).toBeNull()
    })

    test('"No project" says too that the matches were cut', async () => {
      await open({ state: { sessions: Object.fromEntries(many.map((r) => [`neo/${r.id}`, 'p_1'])) }, api: { sessions: full() } })
      await pickProject('All projects', 'No project')
      await userEvent.type(screen.getByRole('searchbox'), 'talk')
      expect(await screen.findByText(/Not every match could be checked/)).toBeInTheDocument()
      expect(screen.queryByText('No matching conversations.')).toBeNull()
    })

    test('"Try again" asks for the older page under "All projects" too', async () => {
      let isDown = true
      const sessions = vi.fn(async ({ profile, offset = 0 }: SessionsQuery) => {
        if (offset && isDown) throw new Error('down')
        return profile === 'neo' ? many.slice(offset, offset + 50) : []
      })
      await open({ api: { sessions } })
      fireEvent.scroll(screen.getByTestId('session-scroll'))
      const again = within(await screen.findByRole('alert')).getByRole('button', { name: 'Try again' })
      isDown = false
      await userEvent.click(again)
      await waitFor(() => expect(texts('.sess-title')).toHaveLength(70))
      expect(screen.queryByRole('alert')).toBeNull()
    })
  })

  test('a bot has its full list, and the filter works with its search and its pages', async () => {
    const all = [...many, row('last', 'Without one', 'neo', 5000)]
    const { api } = setup(<SessionsPage />, {
      state: { sessions: Object.fromEntries(many.map((r) => [`neo/${r.id}`, 'p_1'])) },
      api: { sessions: vi.fn(async ({ profile, offset = 0, q }: SessionsQuery) => (profile === 'neo' ? all.filter((s) => !q || s.title!.includes(q)).slice(offset, offset + 50) : [])) }
    })
    await screen.findByText('Talk 0')
    await userEvent.click(screen.getByRole('button', { name: 'All bots' }))
    await userEvent.click(screen.getByRole('option', { name: /Neo/ }))
    await waitFor(() => expect(texts('.sess-title')).toHaveLength(50))
    expect(tagOf('Talk 3', '.sess-row')).toBe('Webshop')
    await pickProject('All projects', 'No project')
    await waitFor(() => expect(texts('.sess-title')).toEqual(['Without one']))
    await userEvent.type(screen.getByRole('searchbox'), 'Talk')
    expect(await screen.findByText(/Not every match could be checked/)).toBeInTheDocument()
    expect(texts('.sess-title')).toEqual([])
    expect(api.sessions).toHaveBeenLastCalledWith(expect.objectContaining({ q: 'Talk' }))
  })
})

describe('tasks', () => {
  const shown = () => [...document.querySelectorAll('.tk-title, .kcard-title')].map((x) => x.textContent).sort()
  test('all boards by project; a task taken out has none; a board without a project is picked under its name', async () => {
    localStorage.setItem('nisso.kanban.board', 'main')
    setup(<Tasks />)
    expect(await screen.findByText('Fix links')).toBeInTheDocument()
    expect(shown()).toHaveLength(4)
    expect(screen.queryByRole('combobox', { name: 'Board' })).toBeNull()
    expect(['Fix links', 'Linked one', 'Taken out'].map((x) => tagOf(x, '.tk-row'))).toEqual(['Webshop', 'Webshop', null])
    await userEvent.click(screen.getByRole('button', { name: 'Project: All projects' }))
    expect(texts('.pj-menu .pj-menu-name')).toEqual(['All projects', 'Webshop', 'Office', 'Main', 'No project'])
    await userEvent.click(screen.getByRole('menuitemradio', { name: 'Webshop' }))
    expect(shown()).toEqual(['Fix links', 'Linked one'])
    await pickProject('Webshop', 'Main')
    expect(shown()).toEqual(['Buy milk', 'Linked one'])
    await pickProject('Main', 'No project')
    expect(shown()).toEqual(['Buy milk', 'Taken out'])
    // What was chosen without projects is kept for then.
    expect(localStorage.getItem('nisso.kanban.board')).toBe('main')
  })

  test('the cards of the board view show the project above the title', async () => {
    localStorage.setItem('nisso.tasks.view', 'board')
    setup(<Tasks />)
    await screen.findByText('Fix links')
    expect(['Fix links', 'Buy milk'].map((x) => tagOf(x, '.kcard'))).toEqual(['Webshop', null])
    expect(screen.getByText('Buy milk').closest('.kcard')).toHaveTextContent('Main')
  })

  test('the phone has the same filter, and an app that does not say it claims nothing', async () => {
    setup(<Tasks compact />, { state: { tasks: undefined } })
    await screen.findByText('Fix links')
    await pickProject('All projects', 'No project')
    expect(shown()).toEqual([])
    expect(screen.getByRole('alert')).toHaveTextContent('4 items')
  })
})

describe('scheduled jobs', () => {
  const names = () => texts('.cs-name').sort()
  test('every job has its own card with its project, and the filter narrows the list, the bots and the runs', async () => {
    setup(<Cron />)
    await screen.findByText('Broken links')
    expect(names()).toEqual(['Backup', 'Broken links', 'Old report'])
    expect(names().map((x) => tagOf(x!, '.cs-row'))).toEqual([null, 'Webshop', 'Old one'])
    await pickProject('All projects', 'Webshop')
    expect(names()).toEqual(['Broken links'])
    await userEvent.click(screen.getByRole('button', { name: 'All bots' }))
    expect(screen.getAllByRole('option')).toHaveLength(2)
    await pickProject('Webshop', 'No project')
    expect(names()).toEqual(['Backup'])
    await userEvent.click(screen.getByRole('button', { name: 'Runs' }))
    await waitFor(() => expect(document.querySelector('.cs-runs-col')).toHaveTextContent('Backup'))
    expect(document.querySelector('.cs-runs-col')).not.toHaveTextContent('Broken links')
    await pickProject('No project', 'Office')
    await userEvent.click(screen.getByRole('button', { name: 'List' }))
    expect(screen.getByText('No such job.')).toBeInTheDocument()
  })

  const pickInDialog = async (to: string) => {
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: /^Project:/ }))
    await userEvent.click(await screen.findByRole('menuitemradio', { name: to }))
  }
  test('a new one is made in the picked project', async () => {
    const { api } = setup(<Cron />)
    await screen.findByText('Broken links')
    await userEvent.click(screen.getByRole('button', { name: 'New' }))
    expect(screen.getByRole('button', { name: 'Project: No project' })).toBeInTheDocument()
    await pickInDialog('Office')
    expect(screen.getByRole('dialog')).toHaveTextContent("The bot runs with the project's description, and what it makes goes here.")
    fireEvent.change(screen.getByLabelText('What should it do?'), { target: { value: 'x' } })
    await userEvent.click(screen.getByRole('button', { name: 'Create' }))
    await waitFor(() => expect(api.cronCreate).toHaveBeenCalledWith(expect.anything(), 'default', 'p_2'))
    expect(api.projectLink).not.toHaveBeenCalled()
  })

  test('a new one that could not be put into its project is saved, and that is told', async () => {
    const { api } = setup(<Cron />, { api: { cronTrigger: vi.fn(async () => {}) } })
    api.cronCreate.mockResolvedValue({ id: 'new1', notLinked: true } as never)
    await screen.findByText('Broken links')
    await userEvent.click(screen.getByRole('button', { name: 'New' }))
    await pickInDialog('Office')
    fireEvent.change(screen.getByLabelText('What should it do?'), { target: { value: 'x' } })
    await userEvent.click(screen.getByRole('button', { name: 'Create' }))
    expect(await screen.findByRole('alert')).toHaveTextContent("The routine is saved, but it isn't in the project.")
    expect(within(screen.getByRole('dialog')).queryByRole('button', { name: 'Create' })).toBeNull()
    expect(api.cronCreate).toHaveBeenCalledTimes(1)
  })

  const edit = async (name: string) => {
    await userEvent.click(await screen.findByRole('button', { name: new RegExp(name) }))
    await userEvent.click(screen.getByRole('button', { name: 'Edit' }))
  }
  test('an edit changes the project only when the field was changed', async () => {
    const { api } = setup(<Cron />)
    await edit('Broken links')
    expect(screen.getByRole('button', { name: 'Project: Webshop' })).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(api.projectLink).not.toHaveBeenCalled()
    await userEvent.click(screen.getByRole('button', { name: 'Edit' }))
    await pickInDialog('No project')
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(api.projectLink).toHaveBeenCalledWith({ kind: 'job', key: 'neo/j1' }, null))
    await waitFor(() => expect(tagOf('Broken links', '.cs-row')).toBeNull())
  })

  test('an archived project stays shown; when the move fails the job is saved all the same', async () => {
    const { api } = setup(<Cron />)
    await edit('Old report')
    expect(screen.getByRole('button', { name: 'Project: Old one' })).toBeInTheDocument()
    await pickInDialog('Office')
    api.projectLink!.mockRejectedValueOnce(new Error('Disk full'))
    const loads = api.cronJobs.mock.calls.length
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('The routine is saved, but its project was not changed: Disk full')
    expect(api.cronUpdate).toHaveBeenCalledTimes(1)
    expect(api.cronJobs.mock.calls.length).toBeGreaterThan(loads)
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(api.projectLink).toHaveBeenCalledTimes(2)
  })

  test('Esc in the list of projects closes only that', async () => {
    setup(<Cron />)
    await screen.findByText('Broken links')
    await userEvent.click(screen.getByRole('button', { name: 'New' }))
    await userEvent.click(screen.getByRole('button', { name: 'Project: No project' }))
    await userEvent.keyboard('{Escape}')
    expect(screen.queryByRole('menu')).toBeNull()
    expect(document.querySelector('.cd')).toBeInTheDocument()
  })

  test('with the feature off the dialog has no such field, and an edit calls nothing of projects', async () => {
    const { api } = setup(<Cron />, { state: { enabled: false, projects: [] } })
    await edit('Broken links')
    expect(document.querySelector('.cd')!.innerHTML).not.toContain('pj-')
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(api.cronUpdate).toHaveBeenCalled())
    expect(api.projectLink).not.toHaveBeenCalled()
  })
})

describe('apps', () => {
  test('a card names its project, and the filter narrows the apps and what conversations made', async () => {
    const source = (s: string, name: string) => ({ session: { id: s, title: `T ${s}`, profile: 'neo' }, rows: [{ id: 1, role: 'assistant', content: `See [${name}](https://${name}.example/a)`, tool_calls: null, tool_name: null, tool_call_id: null, timestamp: NOW }] })
    setup(<PublishedAppsPage />, { api: { adminRecentArtifactsSource: vi.fn(async (_n: unknown, p: string) => (p === 'neo' ? [source('s1', 'one'), source('s2', 'two')] : [])) } })
    await screen.findByText('Order form')
    await waitFor(() => expect(document.querySelectorAll('.ap-row')).toHaveLength(2))
    expect(['Order form', 'Menu'].map((x) => tagOf(x, '.ap-card'))).toEqual(['Webshop', null])
    await pickProject('All projects', 'Webshop')
    expect(texts('.ap-title')).toEqual(['Order form'])
    expect(document.querySelectorAll('.ap-row')).toHaveLength(1)
    await pickProject('Webshop', 'Office')
    expect(screen.getByText('No matching apps.')).toBeInTheDocument()
    await pickProject('Office', 'No project')
    expect(texts('.ap-title')).toEqual(['Menu'])
    expect(document.querySelectorAll('.ap-row')).toHaveLength(0)
    expect(screen.getByRole('alert')).toHaveTextContent('1 item has')
  })

  test('"Try again" reads the artifacts again too, though they were read just now', async () => {
    let origin: 'unknown' | null = 'unknown'
    const rows = [{ id: 1, role: 'assistant', content: 'See [one](https://one.example/a)', tool_calls: null, tool_name: null, tool_call_id: null, timestamp: NOW }]
    setup(<PublishedAppsPage />, { api: { adminRecentArtifactsSource: vi.fn(async (_n: unknown, p: string) => (p === 'neo' ? [{ session: { id: 's2', title: 'T', profile: 'neo', origin }, rows }] : [])) } })
    await waitFor(() => expect(document.querySelectorAll('.ap-row')).toHaveLength(1))
    await pickProject('All projects', 'No project')
    expect(document.querySelectorAll('.ap-row')).toHaveLength(0)
    origin = null
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(document.querySelectorAll('.ap-row')).toHaveLength(1))
    expect(screen.queryByRole('alert')).toBeNull()
  })

  test('what a conversation made that surely has no project is under "No project"', async () => {
    const rows = [{ id: 1, role: 'assistant', content: 'See [one](https://one.example/a)', tool_calls: null, tool_name: null, tool_call_id: null, timestamp: NOW }]
    setup(<PublishedAppsPage />, { api: { adminRecentArtifactsSource: vi.fn(async (_n: unknown, p: string) => (p === 'neo' ? [{ session: { id: 's2', title: 'T', profile: 'neo', origin: null }, rows }] : [])) } })
    await waitFor(() => expect(document.querySelectorAll('.ap-row')).toHaveLength(1))
    await pickProject('All projects', 'No project')
    expect(document.querySelectorAll('.ap-row')).toHaveLength(1)
    expect(screen.queryByRole('alert')).toBeNull()
  })
})

describe('documents', () => {
  const side = () => within(screen.getByRole('complementary'))
  test("a project's folder has its mark in the list and the tree, and the sidebar opens it", async () => {
    const { api } = setup(<Files />)
    await waitFor(() => expect(document.querySelectorAll('.dc-row')).toHaveLength(3))
    const marked = () => [...document.querySelectorAll('.dc-row')].filter((r) => r.querySelector('.pj-mark')).map((r) => r.querySelector('.dc-name')!.textContent)
    expect(marked()).toEqual(['shop'])
    expect([...document.querySelectorAll('.dc-tree-row')].filter((r) => r.querySelector('.pj-mark')).map((r) => r.querySelector('.dc-tree-name')!.textContent)).toEqual(['shop'])
    expect(screen.getByText("Project folders show the project's mark")).toBeInTheDocument()
    expect(side().queryByRole('button', { name: 'Old one' })).toBeNull()
    await userEvent.click(side().getByRole('button', { name: 'Office' }))
    expect(api.projectFolder).toHaveBeenCalledWith('p_2')
    expect(await screen.findByRole('heading', { level: 1, name: 'office' })).toBeInTheDocument()
    expect(screen.queryByText("Project folders show the project's mark")).toBeNull()
  })

  test('a folder that cannot be opened is told', async () => {
    setup(<Files />, { api: { projectFolder: vi.fn(async () => Promise.reject(new Error('Not now'))) } })
    await userEvent.click(await screen.findByRole('button', { name: 'Webshop' }))
    expect(await screen.findByText('Not now')).toBeInTheDocument()
  })
})

describe('the search', () => {
  const open = (o: Parameters<typeof setup>[1] = {}) => setup(<CommandPalette onClose={() => {}} />, o)
  const search = (q: string) => userEvent.type(screen.getByRole('combobox'), q)
  test('finds projects first, the archived ones last and marked, and opens them', async () => {
    const { nav } = open({ state: { projects: [{ ...OLD, name: 'Webshop 2024' }, SHOP] } })
    await search('webs')
    const group = await screen.findByRole('group', { name: 'Projects' })
    expect(screen.getAllByRole('group')[0]).toBe(group)
    expect(within(group).getAllByRole('option').map((x) => [x.querySelector('.qs-title')!.textContent, x.querySelector('.qs-hint')!.textContent])).toEqual([['Webshop', 'Project'], ['Webshop 2024', 'Archived project']])
    await userEvent.keyboard('{Enter}')
    expect(nav.openProject).toHaveBeenCalledWith('p_1')
  })

  test('a conversation, a task and a file show their project', async () => {
    open({ api: { sessions: vi.fn(async ({ profile }: SessionsQuery) => (profile === 'neo' ? [row('s1', 'Links page')] : [])) } })
    await search('links')
    await screen.findByText('links.md')
    expect(['Links page', 'Fix links', 'links.md', 'links.txt'].map((x) => tagOf(x, '.qs-row'))).toEqual(['Webshop', 'Webshop', 'Webshop', null])
  })

  test('one that was opened lately is gone from there with its project, or with the feature', async () => {
    localStorage.setItem('nisso.search.recent', JSON.stringify([{ key: 'project:p_1', kind: 'project', title: 'Before', target: { type: 'project', id: 'p_1' } }, { key: 'page:home', kind: 'page', title: 'Home', target: { type: 'page', route: 'home' } }]))
    const { push } = open()
    expect(await screen.findByText('Webshop')).toBeInTheDocument()
    await push({ projects: [OFFICE] })
    expect(texts('.qs-title')).toEqual(['Home'])
    await push({ projects: [SHOP], enabled: false })
    expect(texts('.qs-title')).toEqual(['Home'])
  })
})

describe('the switch', () => {
  const sw = () => screen.findByRole('switch', { name: 'Use projects' })
  test('says that nothing is deleted, and the other screens follow at once', async () => {
    const { api, push } = setup(<><GeneralSection /><ProjectFilter value="all" onChange={() => {}} /></>)
    await waitFor(async () => expect(await sw()).toBeEnabled())
    expect(await sw()).toBeChecked()
    expect(screen.getByText(/Nothing is deleted/)).toBeInTheDocument()
    await userEvent.click(await sw())
    expect(api.projectsSetEnabled).toHaveBeenCalledWith(false)
    await waitFor(() => expect(document.querySelector('.pj-filter')).toBeNull())
    expect(await sw()).not.toBeChecked()
    // Switched on elsewhere.
    await push({ enabled: true })
    expect(await sw()).toBeChecked()
    expect(document.querySelector('.pj-filter')).toBeInTheDocument()
  })

  test('what was saved stays, on every screen, though the projects cannot be read then', async () => {
    const { api } = setup(<><GeneralSection /><ProjectFilter value="all" onChange={() => {}} /></>)
    await waitFor(async () => expect(await sw()).toBeEnabled())
    api.projectsSetEnabled!.mockImplementation(async () => {})
    api.projects!.mockRejectedValue(new Error('down'))
    await userEvent.click(await sw())
    await waitFor(async () => expect(await sw()).toBeEnabled())
    expect(await sw()).not.toBeChecked()
    expect(document.querySelector('.pj-filter')).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  test('goes back when it fails, and says so', async () => {
    const { api } = setup(<GeneralSection />)
    await waitFor(async () => expect(await sw()).toBeEnabled())
    let fail = (): void => {}
    api.projectsSetEnabled!.mockImplementationOnce(() => new Promise((_r, no) => (fail = () => no(new Error('')))))
    await userEvent.click(await sw())
    expect(await sw()).not.toBeChecked()
    await act(async () => fail())
    expect(await sw()).toBeChecked()
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't switch it.")
  })
})
